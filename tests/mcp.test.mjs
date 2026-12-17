// Tests for the JBond core and Bringest's MCP server at /mcp, against the same
// in-memory SQLite shim of D1 the API tests use.
//   node --test tests/api.test.mjs tests/gossip.test.mjs tests/mcp.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequest as mcp, parseHostLink, parseGuestLink, whenTextFor } from "../functions/mcp.js";
import { onRequest as api } from "../functions/api/[[path]].js";
import { handleMcp, ToolError, PROTOCOL_VERSIONS } from "../lib/jbond.js";
import { gossipStats } from "../lib/gossip.js";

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
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { raw: db, prepare: (sql) => wrap(sql), batch: async (stmts) => Promise.all(stmts.map((s) => s.run())) };
}

let ipCounter = 0;
function agent() {
  const DB = fakeD1();
  const ip = `10.9.0.${++ipCounter}`;
  let next = 1;
  const post = async (payload, headers = {}) => {
    const req = new Request("https://bringest.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...headers },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const res = await mcp({ request: req, env: { DB }, params: {} });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const rpc = (method, params) => post({ jsonrpc: "2.0", id: next++, method, params });
  const call = async (name, args) => {
    const { body } = await rpc("tools/call", { name, arguments: args });
    const r = body.result;
    return { ...r, data: r.structuredContent, text: r.content[0].text };
  };
  return { DB, post, rpc, call };
}

const keyOf = (link) => parseHostLink(link).key;

/* ---- protocol ---------------------------------------------------------- */

test("initialize echoes a supported version and names the server", async () => {
  const a = agent();
  const { body } = await a.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(body.result.protocolVersion, "2025-06-18");
  assert.equal(body.result.serverInfo.name, "bringest");
  assert.ok(body.result.capabilities.tools);
  assert.match(body.result.instructions, /host link/);
});

test("initialize answers an unknown version with the newest it has", async () => {
  const { body } = await agent().rpc("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(body.result.protocolVersion, PROTOCOL_VERSIONS[0]);
});

test("tools/list shows the host and guest tools with read-only hints on the readers", async () => {
  const { body } = await agent().rpc("tools/list", {});
  const byName = Object.fromEntries(body.result.tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), ["add_items", "cancel_sign_up", "create_event", "get_event", "get_guest_list", "list_events", "remove_item", "sign_up"]);
  assert.equal(byName.get_event.annotations.readOnlyHint, true);
  assert.equal(byName.list_events.annotations.readOnlyHint, true);
  assert.equal(byName.create_event.annotations.readOnlyHint, false);
  assert.equal(byName.get_guest_list.annotations.readOnlyHint, true);
  assert.equal(byName.remove_item.annotations.destructiveHint, true);
  assert.equal(byName.cancel_sign_up.annotations.destructiveHint, true);
  for (const t of body.result.tools) {
    if (!["remove_item", "cancel_sign_up"].includes(t.name)) assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.handler, undefined);
  }
});

test("ping, notifications, unknown methods and bad bodies", async () => {
  const a = agent();
  assert.deepEqual((await a.rpc("ping")).body.result, {});
  assert.equal((await a.post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await a.rpc("resources/list")).body.error.code, -32601);
  assert.equal((await a.post("{nope")).body.error.code, -32700);
  assert.equal((await a.post([{ jsonrpc: "2.0", id: 1, method: "ping" }])).body.error.code, -32600);
  assert.equal((await a.rpc("tools/call", { name: "drop_tables", arguments: {} })).body.error.code, -32602);
});

test("GET is refused with 405 and Allow: POST", async () => {
  const res = await mcp({ request: new Request("https://bringest.test/mcp"), env: {}, params: {} });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
});

test("a browser Origin from another site is refused; our own is allowed", async () => {
  const a = agent();
  assert.equal((await a.post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await a.post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://bringest.test" })).status, 200);
});

/* ---- tools ------------------------------------------------------------- */

test("create_event makes a host, an event and its list, and returns the links once", async () => {
  const a = agent();
  const r = await a.call("create_event", {
    title: "Friendsgiving",
    starts_at: "2026-12-13T19:00",
    location: "Roma Norte",
    items: ["Green salad", { name: "Pie", qty_needed: 2, host_note: "Any kind" }],
  });
  assert.equal(r.isError, false);
  const d = r.data;
  assert.equal(d.event.title, "Friendsgiving");
  assert.equal(d.event.when, "Sun, Dec 13, 7 PM");
  assert.match(d.guest_link, /^https:\/\/bringest\.test\/e\/[a-z0-9]{12}$/);
  assert.match(d.host_link, /^https:\/\/bringest\.test\/h\/[a-z0-9]{32}$/);
  assert.ok(d.event_editor_link.startsWith(d.host_link + "/"));
  assert.match(d.save_the_host_link, /save/);
  assert.deepEqual(d.items.map((i) => [i.name, i.needed]), [["Green salad", 1], ["Pie", 2]]);
  assert.deepEqual(JSON.parse(r.text), d);

  // The website's own records see it like any other event.
  const kinds = a.DB.raw.prepare("SELECT kind FROM activity_log ORDER BY id").all().map((x) => x.kind);
  assert.deepEqual(kinds, ["host_started", "event_created", "items_added"]);
});

test("create_event under an existing host link never echoes that link", async () => {
  const a = agent();
  const first = (await a.call("create_event", { title: "One" })).data;
  const key = keyOf(first.host_link);
  const r = await a.call("create_event", { title: "Two", host_link: first.host_link });
  assert.equal(r.isError, false);
  assert.equal(r.data.host_link, undefined);
  assert.ok(!r.text.includes(key));
  assert.equal(a.DB.raw.prepare("SELECT COUNT(*) AS n FROM hosts").get().n, 1);
});

test("add_items, get_event and list_events never echo the host key", async () => {
  const a = agent();
  const made = (await a.call("create_event", { title: "Brunch", items: ["Coffee"] })).data;
  const key = keyOf(made.host_link);

  const added = await a.call("add_items", { host_link: made.event_editor_link, items: ["Juice", "Bagels"] });
  assert.equal(added.isError, false);
  assert.deepEqual(added.data.items.map((i) => i.name), ["Coffee", "Juice", "Bagels"]);

  // A guest signs up on the website, with a note only the host should read.
  const item = a.DB.raw.prepare("SELECT id FROM items WHERE name = 'Juice'").get();
  const req = new Request(`https://bringest.test/api/items/${item.id}/claims`, {
    method: "POST",
    headers: { "cf-connecting-ip": "10.8.8.8", "content-type": "application/json" },
    body: JSON.stringify({ guest_name: "Nadia", dish_name: "Fresh OJ", note_to_host: "Running late" }),
  });
  assert.equal((await api({ request: req, env: { DB: a.DB }, params: { path: ["items", item.id, "claims"] } })).status, 200);

  const got = await a.call("get_event", { host_link: made.host_link });
  assert.equal(got.isError, false);
  const juice = got.data.items.find((i) => i.name === "Juice");
  assert.deepEqual(juice.sign_ups, [{ guest: "Nadia", qty: 1, dish: "Fresh OJ", private_note_to_host: "Running late" }]);
  assert.deepEqual(got.data.totals, { items: 3, needed: 3, claimed: 1 });

  const listed = await a.call("list_events", { host_link: made.host_link });
  assert.equal(listed.data.events.length, 1);
  assert.equal(listed.data.events[0].claimed, 1);
  assert.equal(listed.data.events[0].guest_link, made.guest_link);

  for (const r of [added, got, listed]) assert.ok(!r.text.includes(key), "host key leaked");
});

test("with several events and no id, tools ask which one instead of guessing", async () => {
  const a = agent();
  const first = (await a.call("create_event", { title: "A" })).data;
  await a.call("create_event", { title: "B", host_link: first.host_link });
  const r = await a.call("get_event", { host_link: first.host_link });
  assert.equal(r.isError, true);
  assert.match(r.text, /list_events/);
  const ok = await a.call("get_event", { host_link: first.host_link, event_id: first.event.event_id });
  assert.equal(ok.data.event.title, "A");
});

test("bad links, bad ids and missing arguments come back as tool errors", async () => {
  const a = agent();
  const bad = await a.call("list_events", { host_link: "https://example.com/nothing" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /host link/);

  const unknown = await a.call("list_events", { host_link: "https://bringest.test/h/" + "z".repeat(32) });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /isn't valid/);

  const made = (await a.call("create_event", { title: "X" })).data;
  const sneaky = await a.call("get_event", { host_link: made.host_link, event_id: "abc/../../hosts" });
  assert.equal(sneaky.isError, true);

  const missing = await a.call("create_event", {});
  assert.equal(missing.isError, true);
  assert.match(missing.text, /title/);

  const wrongType = await a.call("add_items", { host_link: made.host_link, items: "Chips" });
  assert.equal(wrongType.isError, true);
});

test("agent writes use their own throttle buckets, apart from the website's", async () => {
  const a = agent();
  await a.call("create_event", { title: "Q", items: ["One"] });
  const ids = a.DB.raw.prepare("SELECT id FROM write_rate").all().map((r) => r.id);
  assert.ok(ids.length >= 2);
  for (const id of ids) assert.match(id, /:jbond:(ip|k):/);
});

test("every call is counted for analytics, and Gossip reads it", async () => {
  const a = agent();
  await a.call("create_event", { title: "Counted" });
  await a.call("list_events", { host_link: "nope" });
  const rows = a.DB.raw.prepare("SELECT tool, ok, n FROM agent_calls ORDER BY tool").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ tool: "create_event", ok: 1, n: 1 }, { tool: "list_events", ok: 0, n: 1 }]);
  const stats = await gossipStats(a.DB, "all", { countingFrom: "2000-01-01T00:00:00.000Z" });
  assert.deepEqual(stats.agents, { calls: 2, errors: 1, events: 1 });
});

test("remove_item removes unclaimed items and keeps anything a guest signed up for", async () => {
  const a = agent();
  const made = (await a.call("create_event", { title: "Posada", items: ["Tamales", "Ponche", "Churros"] })).data;
  const key = keyOf(made.host_link);
  const item = a.DB.raw.prepare("SELECT id FROM items WHERE name = 'Tamales'").get();
  const req = new Request(`https://bringest.test/api/items/${item.id}/claims`, {
    method: "POST",
    headers: { "cf-connecting-ip": "10.8.8.9", "content-type": "application/json" },
    body: JSON.stringify({ guest_name: "Paul" }),
  });
  assert.equal((await api({ request: req, env: { DB: a.DB }, params: { path: ["items", item.id, "claims"] } })).status, 200);

  const r = await a.call("remove_item", { host_link: made.host_link, items: ["tamales", " Churros ", "Piñata"] });
  assert.equal(r.isError, false);
  assert.deepEqual(r.data.removed, ["Churros"]);
  assert.deepEqual(r.data.kept.map((k) => k.name), ["Tamales", "Piñata"]);
  assert.match(r.data.kept[0].reason, /Paul/);
  assert.deepEqual(r.data.items.map((i) => i.name), ["Tamales", "Ponche"]);
  assert.equal(a.DB.raw.prepare("SELECT COUNT(*) AS n FROM claims").get().n, 1);
  assert.ok(!r.text.includes(key));

  const empty = await a.call("remove_item", { host_link: made.host_link, items: [] });
  assert.equal(empty.isError, true);
});

/* ---- guest tools ------------------------------------------------------ */

test("a guest with only the guest link can read the list, without private notes or ids", async () => {
  const a = agent();
  const made = (await a.call("create_event", { title: "Posada", items: ["Tamales", "Ponche"] })).data;
  const host = parseHostLink(made.host_link).key;
  const s1 = await a.call("sign_up", { guest_link: made.guest_link, item: "tamales", guest_name: "Paul", dish: "Rajas tamales", serves: 8, note_to_host: "Allergic to nuts" });
  assert.equal(s1.isError, false);

  const g = await a.call("get_guest_list", { guest_link: made.guest_link });
  assert.equal(g.isError, false);
  assert.equal(g.data.event.title, "Posada");
  assert.equal(g.data.event.event_id, undefined);
  const tamales = g.data.items.find((i) => i.name === "Tamales");
  assert.deepEqual(tamales.sign_ups, [{ guest: "Paul", qty: 1, dish: "Rajas tamales", serves: 8 }]);
  for (const leak of ["Allergic", host, s1.data.sign_up_id]) assert.ok(!g.text.includes(leak), `leaked ${leak}`);

  // The host still sees the private note.
  const h = await a.call("get_event", { host_link: made.host_link });
  assert.equal(h.data.items[0].sign_ups[0].private_note_to_host, "Allergic to nuts");
});

test("sign_up returns an id, respects what's left, and the id cancels only that sign-up", async () => {
  const a = agent();
  const made = (await a.call("create_event", { title: "Brunch", items: [{ name: "Juice", qty_needed: 2 }] })).data;
  const mine = await a.call("sign_up", { guest_link: made.guest_link, item: "Juice", guest_name: "Lisa" });
  assert.match(mine.data.sign_up_id, /^[a-z0-9]{8,32}$/);
  assert.deepEqual(mine.data.item_status, { needed: 2, claimed: 1, still_needed: 1 });

  const other = await a.call("sign_up", { guest_link: made.guest_link, item: "Juice", guest_name: "Terry" });
  assert.equal(other.isError, false);
  const full = await a.call("sign_up", { guest_link: made.guest_link, item: "Juice", guest_name: "Erik" });
  assert.equal(full.isError, true);
  assert.match(full.text, /last one|still need/);

  const missing = await a.call("sign_up", { guest_link: made.guest_link, item: "Piñata", guest_name: "Erik" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Juice/);

  const cancel = await a.call("cancel_sign_up", { guest_link: made.guest_link, sign_up_id: mine.data.sign_up_id });
  assert.equal(cancel.isError, false);
  assert.deepEqual(cancel.data.cancelled, { item: "Juice", guest: "Lisa", qty: 1 });
  assert.deepEqual(cancel.data.item_status, { needed: 2, claimed: 1, still_needed: 1 });

  const again = await a.call("cancel_sign_up", { guest_link: made.guest_link, sign_up_id: mine.data.sign_up_id });
  assert.equal(again.isError, true);
  const names = a.DB.raw.prepare("SELECT guest_name FROM claims").all().map((r) => r.guest_name);
  assert.deepEqual(names, ["Terry"]);
});

test("a sign-up id from one event can't cancel through another event's link", async () => {
  const a = agent();
  const one = (await a.call("create_event", { title: "One", items: ["Chips"] })).data;
  const two = (await a.call("create_event", { title: "Two", items: ["Salsa"] })).data;
  const s = await a.call("sign_up", { guest_link: one.guest_link, item: "Chips", guest_name: "Ana" });
  const wrong = await a.call("cancel_sign_up", { guest_link: two.guest_link, sign_up_id: s.data.sign_up_id });
  assert.equal(wrong.isError, true);
  assert.equal(a.DB.raw.prepare("SELECT COUNT(*) AS n FROM claims").get().n, 1);
});

test("hot or cold is passed only when the host asks for it; guest writes use per-event buckets", async () => {
  const a = agent();
  const made = (await a.call("create_event", { title: "Cena", items: ["Soup"] })).data;
  await a.call("sign_up", { guest_link: made.guest_link, item: "Soup", guest_name: "Rosa", served: "hot" });
  const row = a.DB.raw.prepare("SELECT serve_temp FROM claims").get();
  const ask = a.DB.raw.prepare("SELECT ask_temp FROM events").get().ask_temp;
  assert.equal(row.serve_temp, ask ? "hot" : null);
  const buckets = a.DB.raw.prepare("SELECT id FROM write_rate").all().map((r) => r.id);
  assert.ok(buckets.some((b) => /:jbond:g:/.test(b)));
});

test("bad guest links come back as tool errors", async () => {
  const a = agent();
  const r = await a.call("get_guest_list", { guest_link: "https://bringest.test/h/abc" });
  assert.equal(r.isError, true);
  assert.match(r.text, /guest link/);
  const gone = await a.call("get_guest_list", { guest_link: "https://bringest.test/e/zzzzzzzzzzzz" });
  assert.equal(gone.isError, true);
});

test("parseGuestLink takes links and bare slugs", () => {
  assert.equal(parseGuestLink("https://bringest.com/e/6we78sjmtym6"), "6we78sjmtym6");
  assert.equal(parseGuestLink("6we78sjmtym6"), "6we78sjmtym6");
  assert.equal(parseGuestLink("https://bringest.com/h/xyz"), null);
});

/* ---- the core on its own ------------------------------------------------ */

test("a failing analytics adapter never fails the tool call", async () => {
  const server = {
    name: "demo",
    tools: [{ name: "hello", description: "Say hi.", inputSchema: { type: "object" }, readOnly: true, handler: async () => ({ hi: true }) }],
    track: () => { throw new Error("analytics down"); },
  };
  const req = new Request("https://demo.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hello" } }),
  });
  const body = await (await handleMcp(req, server)).json();
  assert.deepEqual(body.result.structuredContent, { hi: true });
});

test("the core reports ToolErrors to the adapter by code, without inputs", async () => {
  const seen = [];
  const server = {
    name: "demo",
    tools: [{ name: "boom", description: "Fail.", inputSchema: { type: "object" }, handler: async () => { throw new ToolError("nope", "No."); } }],
    track: (e) => seen.push(e),
  };
  const req = new Request("https://demo.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boom", arguments: { secret: "s3cret" } } }),
  });
  const body = await (await handleMcp(req, server)).json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, "No.");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].error, "nope");
  assert.equal(seen[0].ok, false);
  assert.ok(!JSON.stringify(seen).includes("s3cret"));
});

test("whenTextFor writes the line guests see", () => {
  assert.equal(whenTextFor("2026-12-13"), "Sun, Dec 13");
  assert.equal(whenTextFor("2026-12-13T09:30"), "Sun, Dec 13, 9:30 AM");
  assert.equal(whenTextFor("2026-12-13T00:00"), "Sun, Dec 13, 12 AM");
  assert.equal(whenTextFor("tomorrow"), null);
});

test("parseHostLink takes links, paths and bare keys", () => {
  const k = "abcdefghjkmnpqrstuvwxyz234567892";
  assert.deepEqual(parseHostLink(`https://bringest.com/h/${k}`), { key: k, eventId: null });
  assert.deepEqual(parseHostLink(`bringest.com/h/${k}/0123456789abcdef`), { key: k, eventId: "0123456789abcdef" });
  assert.deepEqual(parseHostLink(k), { key: k, eventId: null });
  assert.equal(parseHostLink("https://bringest.com/e/abc"), null);
});
