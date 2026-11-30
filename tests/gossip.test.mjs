// Tests for the operator analytics: the page beacon, the activity log, the
// figures behind gossip.bringest.com, and the hostname gate in front of it.
//   node --test tests/gossip.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequest } from "../functions/api/[[path]].js";
import { onRequest as middleware } from "../functions/_middleware.js";
import { gossipStats as statsFrom, verifyAccess, ALLOWED_EMAILS } from "../lib/gossip.js";
// The tests build their own history, so they count from the beginning of time.
const gossipStats = (db, range) => statsFrom(db, range, { countingFrom: "0000" });

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql) => wrap(sql), batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; } };
}

let ipN = 0;
function client() {
  const DB = fakeD1();
  const env = { DB };
  const ip = `10.9.0.${++ipN}`;
  const call = async (method, path, body, headers = {}, cf) => {
    const req = new Request("https://bringest.com/api/" + path, {
      method,
      headers: { "cf-connecting-ip": ip, "user-agent": "Mozilla/5.0 Test", "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (cf) Object.defineProperty(req, "cf", { value: cf });
    const segs = path.split("?")[0].split("/").filter(Boolean);
    const res = await onRequest({ request: req, env, params: { path: segs } });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  call.db = DB;
  return call;
}

const count = async (db, sql, ...a) => (await db.prepare(sql).bind(...a).first()).n;

test("a page view is counted once per visitor, with the kind and referring domain only", async () => {
  const call = client();
  const r1 = await call("POST", "hit", { t: "view", k: "guest", r: "https://www.instagram.com/p/abc" });
  assert.equal(r1.status, 204);
  await call("POST", "hit", { t: "view", k: "guest", r: "" });
  assert.equal(await count(call.db, "SELECT COUNT(*) AS n FROM visitor_days"), 1);
  assert.equal(await count(call.db, "SELECT SUM(n) AS n FROM page_views"), 2);
  const refs = (await call.db.prepare("SELECT ref FROM page_views ORDER BY ref").all()).results.map((r) => r.ref);
  assert.deepEqual(refs, ["", "instagram.com"]);
});

test("the visitor hash is stable across days, so a returning visitor is not recounted", async () => {
  const call = client();
  await call("POST", "hit", { t: "view", k: "home" });
  await call.db.prepare("UPDATE visitor_days SET day = '2026-01-01'").run();
  await call("POST", "hit", { t: "view", k: "home" });
  assert.equal(await count(call.db, "SELECT COUNT(DISTINCT vid) AS n FROM visitor_days"), 1);
  const stats = await gossipStats(call.db, "all");
  assert.equal(stats.reach.visitors, 1);
});

test("nothing identifying is stored: no IP, no path, no user agent", async () => {
  const call = client();
  await call("POST", "hit", { t: "view", k: "host", r: "https://bringest.com/h/secretkey123" });
  const rows = JSON.stringify([
    ...(await call.db.prepare("SELECT * FROM visitor_days").all()).results,
    ...(await call.db.prepare("SELECT * FROM page_views").all()).results,
  ]);
  assert.ok(!rows.includes("10.9.0."), "IP must not be stored");
  assert.ok(!rows.includes("secretkey123"), "a same-site referrer must not keep its path");
  assert.ok(!rows.includes("Mozilla"), "user agent must not be stored");
});

test("each visitor is placed once by country and city, never finer", async () => {
  const call = client();
  const cdmx = { country: "MX", region: "Ciudad de México", city: "Mexico City", postalCode: "03100", latitude: "19.4" };
  await call("POST", "hit", { t: "view", k: "home" }, {}, cdmx);
  await call("POST", "hit", { t: "view", k: "guest" }, {}, cdmx);
  const other = client();
  other.db = call.db;
  await call("POST", "hit", { t: "view", k: "home" }, { "user-agent": "Mozilla/5.0 Other" }, { country: "US", region: "California", city: "Oakland" });
  await call("POST", "hit", { t: "view", k: "home" }, { "user-agent": "Mozilla/5.0 Third" }, { country: "XX" });
  const s = await gossipStats(call.db, "all");
  assert.deepEqual(s.reach.countries.map((c) => [c.country, c.n]), [[null, 1], ["MX", 1], ["US", 1]]);
  assert.deepEqual(s.reach.cities.map((c) => [c.city, c.country, c.n]), [["Mexico City", "MX", 1], ["Oakland", "US", 1]]);
  const rows = JSON.stringify((await call.db.prepare("SELECT * FROM visitor_days").all()).results);
  assert.ok(!rows.includes("03100") && !rows.includes("19.4"), "no postcode or coordinates");
});

test("bots and headless browsers are not counted", async () => {
  const call = client();
  await call("POST", "hit", { t: "view", k: "home" }, { "user-agent": "Mozilla/5.0 HeadlessChrome/120" });
  await call("POST", "hit", { t: "view", k: "home" }, { "user-agent": "WhatsApp/2.23" });
  assert.equal(await count(call.db, "SELECT COUNT(*) AS n FROM visitor_days"), 0);
});

test("vitals land in histograms and come back as p75", async () => {
  const call = client();
  for (const lcp of [1000, 1200, 1400, 5000]) await call("POST", "hit", { t: "vitals", lcp, cls: 0.02, inp: 80 });
  const { speed } = await gossipStats(call.db, "all");
  assert.equal(speed.vitals.lcp.samples, 4);
  assert.equal(speed.vitals.lcp.p75, 1400);
  assert.equal(speed.vitals.lcp.good, 0.75);
  assert.equal(speed.vitals.lcp.poor, 0.25);
});

test("the beacon does not use up a guest's write budget", async () => {
  const call = client();
  for (let i = 0; i < 25; i++) await call("POST", "hit", { t: "view", k: "guest" });
  const { status } = await call("POST", "hosts", {});
  assert.equal(status, 200);
});

test("the activity log follows a host from start to sign-up, and survives deletion", async () => {
  const call = client();
  const { body: h } = await call("POST", "hosts", {});
  const { body: e } = await call("POST", `hosts/${h.host_key}/events`, { title: "Picnic", theme: "plum" });
  const { body: i } = await call("POST", `events/${e.event.id}/items?key=${h.host_key}`, { items: [{ name: "Bread" }, { name: "Ice", qty_needed: 3 }] });
  await call("POST", `items/${i.items[1].id}/claims`, { guest_name: "Ana", qty_claimed: 2, note_to_host: "private" });
  const kinds = (await call.db.prepare("SELECT kind, detail FROM activity_log ORDER BY id").all()).results;
  assert.deepEqual(kinds.map((k) => k.kind), ["host_started", "event_created", "items_added", "signup"]);
  assert.equal(kinds[1].detail, "plum");
  assert.equal(kinds[2].detail, "2");
  const blob = JSON.stringify((await call.db.prepare("SELECT * FROM activity_log").all()).results);
  for (const s of ["Picnic", "Bread", "Ana", "private", h.host_key]) assert.ok(!blob.includes(s), `log must not hold "${s}"`);

  await call("DELETE", `events/${e.event.id}?key=${h.host_key}`);
  const stats = await gossipStats(call.db, "all");
  assert.equal(stats.funnel.events, 1, "a deleted event still counts as created");
  assert.equal(stats.funnel.activated, 1);
  assert.equal(stats.guests.signups, 1);
  assert.equal(stats.log[0].kind, "event_deleted");
});

test("excluded hosts disappear from every figure built from the database", async () => {
  const call = client();
  const { body: h } = await call("POST", "hosts", {});
  await call("POST", `hosts/${h.host_key}/events`, { title: "Test" });
  const host = await call.db.prepare("SELECT id FROM hosts").first();
  await call.db.prepare("INSERT INTO excluded_hosts (host_id) VALUES (?)").bind(host.id).run();
  const stats = await gossipStats(call.db, "all");
  assert.equal(stats.funnel.started, 0);
  assert.equal(stats.funnel.events, 0);
  assert.equal(stats.log.length, 0);
});

test("the funnel and watch figures add up", async () => {
  const call = client();
  for (let n = 0; n < 3; n++) await call("POST", "hit", { t: "view", k: "home" }, { "cf-connecting-ip": `1.1.1.${n}` });
  const a = (await call("POST", "hosts", {})).body.host_key;
  await call("POST", "hosts", {}); // started, never made an event
  const { body: e } = await call("POST", `hosts/${a}/events`, { title: "One", starts_at: "2026-12-24T18:00" });
  await call("POST", `hosts/${a}/events`, { title: "Two" });
  await call("POST", `events/${e.event.id}/items?key=${a}`, { name: "Pie" });
  const s = await gossipStats(call.db, "7d");
  assert.deepEqual(
    [s.funnel.visitors, s.funnel.started, s.funnel.newHosts, s.funnel.events, s.funnel.withItems, s.funnel.activated],
    [3, 2, 1, 2, 1, 0]
  );
  assert.equal(s.hosts.startedNoEvent, 1);
  assert.equal(s.hosts.repeat, 1);
  assert.equal(s.hosts.dated, 1);
  assert.equal(s.series.length, 8);
  assert.equal(s.series.reduce((n, d) => n + d.newHosts, 0), s.funnel.newHosts, "daily new hosts add up");
});

test("API requests and 5xx errors are counted per day", async () => {
  const call = client();
  await call("GET", "public/nope");
  await call("GET", "health");
  const row = await call.db.prepare("SELECT total, errors FROM api_daily").first();
  assert.equal(row.total, 2);
  assert.equal(row.errors, 0, "a 404 is not an error");
});

/* ---- the hostname gate ------------------------------------------------- */

const ctx = (url, extra = {}) => {
  let nexted = false;
  return {
    request: new Request(url, extra),
    env: { DB: fakeD1(), ASSETS: { fetch: async () => new Response("<html>gossip</html>") } },
    next: async () => { nexted = true; return new Response("app"); },
    get nexted() { return nexted; },
  };
};

test("bringest.com passes straight through, but cannot serve the dashboard file", async () => {
  const c = ctx("https://bringest.com/e/abc");
  assert.equal(await (await middleware(c)).text(), "app");
  const hidden = ctx("https://bringest.com/gossip/");
  assert.equal((await middleware(hidden)).status, 404);
  assert.equal(hidden.nexted, false);
  assert.equal((await middleware(ctx("https://bringest.pages.dev/gossip/index.html"))).status, 404);
});

test("the dashboard refuses every request without a valid Access token", async () => {
  for (const path of ["/", "/stats", "/fonts/x.woff2", "/api/hosts"]) {
    const c = ctx("https://gossip.bringest.com" + path);
    const res = await middleware(c);
    assert.equal(res.status, 403, path);
    assert.equal(c.nexted, false, path);
  }
  const forged = ctx("https://gossip.bringest.com/stats", { headers: { "cf-access-jwt-assertion": "a.b.c" } });
  assert.equal((await middleware(forged)).status, 403);
});

test("a correctly signed Access token for an allowed email is accepted, any other is not", async () => {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1" };
  const team = "team.cloudflareaccess.com", aud = "aud123";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    assert.equal(String(u), `https://${team}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const sign = async (claims) => {
    const head = enc({ alg: "RS256", kid: "k1" }), body = enc(claims);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
  };
  const env = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud };
  const good = { iss: `https://${team}`, aud: [aud], exp: Date.now() / 1000 + 600, email: ALLOWED_EMAILS[0] };
  const req = (jwt) => new Request("https://gossip.bringest.com/", { headers: { "cf-access-jwt-assertion": jwt } });
  try {
    assert.equal(await verifyAccess(req(await sign(good)), env), ALLOWED_EMAILS[0]);
    assert.equal(await verifyAccess(req(await sign({ ...good, email: "someone@else.com" })), env), null);
    assert.equal(await verifyAccess(req(await sign({ ...good, aud: ["other"] })), env), null);
    assert.equal(await verifyAccess(req(await sign({ ...good, exp: 1 })), env), null);
    const t = await sign(good);
    assert.equal(await verifyAccess(req(t.slice(0, -4) + "AAAA"), env), null, "tampered signature");
    // Service tokens: only an allowed Client ID gets in, and none by default.
    const svc = { iss: `https://${team}`, aud: [aud], exp: Date.now() / 1000 + 600, sub: "", common_name: "abc.access" };
    assert.equal(await verifyAccess(req(await sign(svc)), env), null, "no service tokens allowed by default");
    const envSvc = { ...env, ALLOWED_SERVICE_TOKENS: "abc.access" };
    assert.equal(await verifyAccess(req(await sign(svc)), envSvc), "service:abc.access");
    assert.equal(await verifyAccess(req(await sign({ ...svc, common_name: "other.access" })), envSvc), null);
    assert.equal(await verifyAccess(req(await sign({ ...svc, aud: ["other"] })), envSvc), null);
    assert.equal(await verifyAccess(req(await sign({ ...svc, email: "someone@else.com" })), envSvc), null,
      "an identity token for a wrong email doesn't fall through to the service check");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the sweep deletes visitor fingerprints older than 25 months and keeps recent ones", async () => {
  const { sweepExpired } = await import("../functions/api/[[path]].js");
  const call = client();
  await call("POST", "hit", { t: "view", k: "home" });
  await call.db.prepare("INSERT INTO visitor_days (day, vid, kind) VALUES ('2023-01-01', 'old', 'home')").run();
  await sweepExpired(call.db, {});
  const rows = (await call.db.prepare("SELECT vid FROM visitor_days").all()).results;
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].vid, "old");
});

test("the beacon is recorded when the runtime finishes work after responding", async () => {
  const DB = fakeD1();
  const pending = [];
  const req = new Request("https://bringest.com/api/hit", {
    method: "POST",
    headers: { "cf-connecting-ip": "7.7.7.7", "user-agent": "Mozilla/5.0 Chrome/131" },
    body: JSON.stringify({ t: "view", k: "home" }),
  });
  const res = await onRequest({ request: req, env: { DB }, params: { path: ["hit"] }, waitUntil: (p) => pending.push(p) });
  assert.equal(res.status, 204);
  await Promise.all(pending);
  assert.equal(await count(DB, "SELECT COUNT(*) AS n FROM visitor_days"), 1);
});

test("shares of visitors only count hosts and events from when visitors were first counted", async () => {
  const call = client();
  const { body: h } = await call("POST", "hosts", {});
  await call("POST", `hosts/${h.host_key}/events`, { title: "Before the counter" });
  await call.db.prepare("UPDATE activity_log SET at = '2026-01-01T00:00:00.000Z'").run();
  await call("POST", "hit", { t: "view", k: "home" });
  const s = await gossipStats(call.db, "all");
  assert.equal(s.funnel.events, 1, "the range still shows every event");
  assert.equal(s.conv.events, 0, "but none of them are divided by visitors");
  assert.equal(s.conv.visitors, 1);
  assert.ok(s.conv.since, "and the window is labelled");
});

test("a host started from an uncounted browser is excluded from the start", async () => {
  const call = client();
  await call("POST", "hosts", { uncounted: true });
  await call("POST", "hosts", {});
  const s = await gossipStats(call.db, "all");
  assert.equal(s.funnel.started, 1);
});

test("the log follows the chosen range", async () => {
  const call = client();
  await call("POST", "hosts", {});
  await call("POST", "hosts", {});
  await call.db.prepare("UPDATE activity_log SET at = '2026-01-01T00:00:00.000Z' WHERE id = 1").run();
  assert.equal((await gossipStats(call.db, "7d")).log.length, 1);
  assert.equal((await gossipStats(call.db, "all")).log.length, 2);
});

test("a browser carrying the opt-out cookie is not counted, and its hosts are excluded", async () => {
  const call = client();
  const jar = { cookie: "other=1; bringest_uncounted=1" };
  await call("POST", "hit", { t: "view", k: "home" }, jar);
  await call("POST", "hit", { t: "vitals", lcp: 900 }, jar);
  await call("POST", "hosts", {}, jar);
  assert.equal(await count(call.db, "SELECT COUNT(*) AS n FROM visitor_days"), 0);
  assert.equal(await count(call.db, "SELECT COUNT(*) AS n FROM vitals"), 0);
  assert.equal((await gossipStats(call.db, "all")).funnel.started, 0);
});

test("nothing before the counting date reaches the dashboard, but it stays in the database", async () => {
  const call = client();
  await call("POST", "hosts", {});
  await call.db.prepare("UPDATE activity_log SET at = '2026-01-01T00:00:00.000Z'").run();
  await call("POST", "hosts", {});
  const s = await statsFrom(call.db, "all", { countingFrom: "2026-06-01T00:00:00.000Z" });
  assert.equal(s.funnel.started, 1);
  assert.equal(s.log.length, 1);
  assert.equal(await count(call.db, "SELECT COUNT(*) AS n FROM activity_log"), 2);
});
