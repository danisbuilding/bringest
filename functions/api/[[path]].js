// Potluck API — Cloudflare Pages Functions + D1
// Bind your D1 database to the name "DB" in the Pages project settings.

const MAX_ACTIVE_EVENTS = 25;
const MAX_ITEMS = 100;
const MAX_CLAIMS_PER_ITEM = 40;
// The editor normalises every photo to 1200x600 JPEG before upload, which lands
// well under this. The cap exists for callers that skip the editor.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
// Anonymous guest writes are the abuse surface, so they get the tight budget.
// Host writes are already gated by a secret key and need headroom for adding
// items one at a time.
const GUEST_WRITES_PER_MINUTE = 20;
const HOST_WRITES_PER_MINUTE = 120;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const fail = (status, message) => json({ error: message }, status);

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

function token(len) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function clean(value, max) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

// Only these two values are ever stored; anything else becomes null rather
// than writing an arbitrary string that the client would render.
function temp(value) {
  const v = clean(value, 10);
  return v === "hot" || v === "cold" ? v : null;
}

function serves(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(999, n);
}

// A floating local date-time, "YYYY-MM-DDTHH:MM", with no zone and no offset:
// 3pm means 3pm where the event is, and a stored offset would be wrong the
// moment a guest in another zone read it. Optional — when_text stays the thing
// guests actually see, and this exists so a calendar file can be generated.
function startsAt(value) {
  // Deliberately not clean(): that truncates to the limit, which would turn a
  // malformed "2026-11-28T15:00:00" into a valid-looking value instead of
  // rejecting it. A fixed-shape field is checked whole or not at all.
  const v = clean(value, 64);
  if (!v || v.length > 16) return null;
  // A bare date is allowed and means an all-day entry; a host who knows the day
  // but not the hour should not have one guessed for them.
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(v)) return null;
  const [y, mo, d] = v.slice(0, 10).split("-").map(Number);
  const [h, mi] = v.length > 10 ? v.slice(11).split(":").map(Number) : [0, 0];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59) return null;
  // Rejects a date that does not exist, such as 2026-02-30.
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return v;
}

// Sniffed from the bytes, never from the content-type header, which the caller
// controls. Only JPEG is accepted: the editor always encodes JPEG, so anything
// else means the upload did not come from it.
function isJpeg(bytes) {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

// The column stores the public path; the R2 key is the same string without the
// leading slash. One rule, so upload, delete and serve cannot drift apart.
const objectKeyFor = (path) => String(path || "").replace(/^\//, "");

function qty(value, fallback = 1) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(99, Math.max(1, n));
}

// Per-IP write throttle. Cheap counter table, one row per IP per minute bucket.
async function throttled(db, request, tag, limit) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const bucket = Math.floor(Date.now() / 60000);
  const id = `${bucket}:${tag}:${ip}`;
  await db
    .prepare("INSERT INTO write_rate (id, bucket, n) VALUES (?, ?, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1")
    .bind(id, bucket)
    .run();
  const row = await db.prepare("SELECT n FROM write_rate WHERE id = ?").bind(id).first();
  if (bucket % 30 === 0) {
    await db.prepare("DELETE FROM write_rate WHERE bucket < ?").bind(bucket - 5).run();
  }
  return row && row.n > limit;
}

// How many more of this item may still be claimed, ignoring one existing claim.
async function remainingFor(db, item, excludeClaimId = null) {
  const row = await db
    .prepare("SELECT COALESCE(SUM(qty_claimed), 0) AS taken FROM claims WHERE item_id = ? AND id IS NOT ?")
    .bind(item.id, excludeClaimId)
    .first();
  return item.qty_needed - row.taken;
}

// D1 returns { meta: { changes } }; the test shim mirrors that shape.
// A guarded write that writes nothing lost its race or broke an invariant.
function wrote(result) {
  return (result && result.meta && result.meta.changes) || 0;
}

async function hostByKey(db, key) {
  if (!key || key.length < 16) return null;
  return db.prepare("SELECT * FROM hosts WHERE host_key = ?").bind(key).first();
}

async function ownedEvent(db, eventId, key) {
  const host = await hostByKey(db, key);
  if (!host) return null;
  const event = await db
    .prepare("SELECT * FROM events WHERE id = ? AND host_id = ?")
    .bind(eventId, host.id)
    .first();
  return event ? { host, event } : null;
}

// ---- operator analytics --------------------------------------------------
// Feeds gossip.bringest.com. Nothing here ever stores a title, a name, a note,
// a key, a path or an IP: ids, kinds, counts and timings only.

// One row per thing that happened. Rows outlive the event they describe, which
// is the point: counts survive deletions and the retention sweep.
async function logActivity(db, kind, hostId, eventId, detail = null) {
  try {
    await db
      .prepare("INSERT INTO activity_log (at, kind, host_id, event_id, detail) VALUES (?, ?, ?, ?, ?)")
      .bind(now(), kind, hostId || null, eventId || null, detail == null ? null : String(detail).slice(0, 40))
      .run();
  } catch {
    // Logging must never fail a write the user is waiting on.
  }
}

const VIEW_KINDS = new Set(["home", "host", "guest", "legal", "other"]);
// Link-preview fetchers and crawlers rarely run the beacon, but some do, and the
// headless browser used to record the demo always would.
const NOT_A_PERSON = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|preview|facebookexternalhit|whatsapp|telegram|discord|slack/i;
// Histogram steps for the three Core Web Vitals; p75 is read back from these.
const VITALS = {
  lcp: { step: 100, max: 100 },  // ms, to 10s
  inp: { step: 8, max: 125 },    // ms, to 1s
  cls: { step: 0.01, max: 100 }, // score, to 1.0
};

let visitorSalt = null;
async function saltFor(db) {
  if (visitorSalt) return visitorSalt;
  const fresh = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
  await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('visitor_salt', ?)").bind(fresh).run();
  const row = await db.prepare("SELECT v FROM meta WHERE k = 'visitor_salt'").first();
  visitorSalt = row.v;
  return visitorSalt;
}

// A one-way hash of IP + browser + a secret that never leaves the database.
// Stable, so a returning visitor is not counted twice; no cookie, nothing kept
// on the device, and the IP itself is never written anywhere.
async function visitorId(db, request) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  const data = new TextEncoder().encode(`${await saltFor(db)}|${ip}|${ua}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The referring site's bare domain, or "" for direct, chat apps and our own pages.
function refHost(raw, request) {
  try {
    const h = new URL(String(raw || "")).hostname.toLowerCase().replace(/^www\./, "");
    const self = new URL(request.url).hostname.toLowerCase().replace(/^www\./, "");
    if (!h || h === self || !/^[a-z0-9.-]{1,60}$/.test(h)) return "";
    return h;
  } catch {
    return "";
  }
}

// Set by the switch on gossip.bringest.com, only in the operator's browsers.
const isUncounted = (request) => /(?:^|;\s*)bringest_uncounted=1/.test(request.headers.get("cookie") || "");

// Where Cloudflare places the visitor, from its own IP lookup at the edge:
// a country code, a region and a city name. The IP itself is never kept.
function placeOf(request) {
  const cf = request.cf || {};
  const tidy = (v, n) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);
  const country = tidy(cf.country, 2);
  return [country && /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1" ? country : null,
    tidy(cf.region, 60), tidy(cf.city, 60)];
}

async function recordHit(db, request, body) {
  if (NOT_A_PERSON.test(request.headers.get("user-agent") || "") || isUncounted(request)) return;
  const day = now().slice(0, 10);
  if (body.t === "view") {
    const kind = VIEW_KINDS.has(body.k) ? body.k : "other";
    const vid = await visitorId(db, request);
    await db.batch([
      db
        .prepare("INSERT OR IGNORE INTO visitor_days (day, vid, kind, country, region, city) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(day, vid, kind, ...placeOf(request)),
      db.prepare(
        `INSERT INTO page_views (day, kind, ref, n) VALUES (?, ?, ?, 1)
         ON CONFLICT(day, kind, ref) DO UPDATE SET n = n + 1`
      ).bind(day, kind, refHost(body.r, request)),
    ]);
  } else if (body.t === "vitals") {
    const stmts = [];
    for (const [metric, { step, max }] of Object.entries(VITALS)) {
      const v = Number(body[metric]);
      if (!Number.isFinite(v) || v < 0) continue;
      const b = Math.min(max, Math.round(v / step));
      stmts.push(
        db.prepare(
          `INSERT INTO vitals (day, metric, b, n) VALUES (?, ?, ?, 1)
           ON CONFLICT(day, metric, b) DO UPDATE SET n = n + 1`
        ).bind(day, metric, b)
      );
    }
    if (stmts.length) await db.batch(stmts);
  }
}

async function countRequest(db, status) {
  await db
    .prepare(
      `INSERT INTO api_daily (day, total, errors) VALUES (?, 1, ?)
       ON CONFLICT(day) DO UPDATE SET total = total + 1, errors = errors + excluded.errors`
    )
    .bind(now().slice(0, 10), status >= 500 ? 1 : 0)
    .run();
}

// Columns a guest may see. `note_to_host` is deliberately absent: it must never
// leave the server on a public request, so it is excluded from the SELECT
// rather than merely left unrendered by the client.
// Validated server-side: an unknown value falls back to forest rather than
// writing an arbitrary string that the client would put into the DOM.
const THEME_KEYS = ["forest","teal","ocean","indigo","plum","oxblood","chocolate","charcoal","burnt"];
const themeKey = (v) => (THEME_KEYS.includes(v) ? v : null);

const GUEST_CLAIM_COLS =
  "c.id, c.item_id, c.guest_name, c.qty_claimed, c.guest_note, " +
  "c.dish_name, c.serve_temp, c.serves, c.created_at";
const HOST_CLAIM_COLS = GUEST_CLAIM_COLS + ", c.note_to_host";

async function loadItems(db, eventId, audience = "host") {
  const items = (
    await db
      .prepare("SELECT * FROM items WHERE event_id = ? ORDER BY sort_order, created_at")
      .bind(eventId)
      .all()
  ).results;
  if (!items.length) return [];
  const cols = audience === "guest" ? GUEST_CLAIM_COLS : HOST_CLAIM_COLS;
  const claims = (
    await db
      .prepare(
        `SELECT ${cols} FROM claims c JOIN items i ON i.id = c.item_id
         WHERE i.event_id = ? ORDER BY c.created_at`
      )
      .bind(eventId)
      .all()
  ).results;
  const byItem = new Map();
  for (const c of claims) {
    if (!byItem.has(c.item_id)) byItem.set(c.item_id, []);
    byItem.get(c.item_id).push(c);
  }
  return items.map((i) => ({ ...i, claims: byItem.get(i.id) || [] }));
}

/* ---------- retention ----------
   An event is deleted after three years with no activity. Pages has no cron,
   so the sweep rides on ordinary writes; at a three-year horizon it does not
   matter that it only runs while someone is using the app. It is bounded per
   run and executed after the response via waitUntil, so it can never make a
   request slower. */
const RETAIN_MS = 3 * 365.25 * 24 * 60 * 60 * 1000;
const VISITOR_RETAIN_MS = 25 * 30.44 * 24 * 60 * 60 * 1000;
const SWEEP_ODDS = 0.004;       // ~1 write in 250
const SWEEP_BATCH = 10;

// Which event a write affects. Resolved BEFORE the route runs, because a
// delete removes the very row this lookup needs.
async function eventIdFor(db, segs) {
  if (!segs[1]) return null;
  if (segs[0] === "events") return segs[1];
  if (segs[0] === "items") {
    const row = await db.prepare("SELECT event_id FROM items WHERE id = ?").bind(segs[1]).first();
    return row ? row.event_id : null;
  }
  if (segs[0] === "claims") {
    const row = await db
      .prepare("SELECT event_id FROM items WHERE id = (SELECT item_id FROM claims WHERE id = ?)")
      .bind(segs[1])
      .first();
    return row ? row.event_id : null;
  }
  return null;
}

// Exported so the tests can run it directly rather than waiting on a dice roll.
export async function sweepExpired(db, env) {
  const cutoff = new Date(Date.now() - RETAIN_MS).toISOString();
  const { results } = await db
    .prepare(
      "SELECT id, header_image FROM events WHERE COALESCE(updated_at, created_at) < ? LIMIT ?"
    )
    .bind(cutoff, SWEEP_BATCH)
    .all();

  for (const e of results || []) {
    if (e.header_image && env.IMG) {
      try { await env.IMG.delete(objectKeyFor(e.header_image)); } catch {}
    }
    await db.prepare("DELETE FROM claims WHERE item_id IN (SELECT id FROM items WHERE event_id = ?)").bind(e.id).run();
    await db.prepare("DELETE FROM items WHERE event_id = ?").bind(e.id).run();
    await db.prepare("DELETE FROM events WHERE id = ?").bind(e.id).run();
  }

  // Visitor fingerprints go after 25 months, as the privacy policy says.
  const fpCutoff = new Date(Date.now() - VISITOR_RETAIN_MS).toISOString().slice(0, 10);
  try {
    await db.prepare("DELETE FROM visitor_days WHERE day < ?").bind(fpCutoff).run();
  } catch {}

  // A host row whose events have all gone is unreachable: its key opens an
  // empty dashboard and nothing points at it.
  await db
    .prepare(
      "DELETE FROM hosts WHERE created_at < ? AND id NOT IN (SELECT host_id FROM events)"
    )
    .bind(cutoff)
    .run();

  return (results || []).length;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const segs = (params.path || []).filter(Boolean);
  const write = request.method !== "GET";

  // The page beacon. Answered at once and recorded afterwards; it is not a
  // write in the throttle's or the retention clock's sense.
  if (segs[0] === "hit" && segs.length === 1 && request.method === "POST") {
    if (env.DB) {
      // The body has to be read before the response goes out: once it has,
      // the runtime discards the request stream and a later read gets nothing.
      let body = {};
      try { body = JSON.parse(await request.text()) || {}; } catch {}
      const work = recordHit(env.DB, request, body).catch((err) => console.error("hit", err));
      if (context.waitUntil) context.waitUntil(work); else await work;
    }
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  // Resolved before the route, used after it: a successful delete would leave
  // nothing to resolve from.
  const touchId = write && env.DB ? await eventIdFor(env.DB, segs).catch(() => null) : null;

  const res = await handle(context);

  if (env.DB) {
    const counted = countRequest(env.DB, res.status).catch(() => {});
    if (context.waitUntil) context.waitUntil(counted); else await counted;
  }

  // Only a write that actually succeeded counts as activity, so a rejected or
  // throttled request can't extend anyone's retention clock.
  if (write && env.DB && res.status < 400) {
    const after = (async () => {
      if (touchId) {
        await env.DB.prepare("UPDATE events SET updated_at = ? WHERE id = ?")
          .bind(now(), touchId)
          .run();
      }
      if (Math.random() < SWEEP_ODDS) await sweepExpired(env.DB, env);
    })().catch(() => {});
    if (context.waitUntil) context.waitUntil(after); else await after;
  }

  return res;
}

async function handle(context) {
  const { request, env, params } = context;
  const db = env.DB;
  const segs = (params.path || []).filter(Boolean);
  const method = request.method;
  const url = new URL(request.url);
  const key = url.searchParams.get("key");

  if (method !== "GET") {
    // Anonymous surfaces: claim create/edit/delete, and host-key minting.
    // Everything else carries a host key (in the path or the query string).
    const anon =
      segs[0] === "claims" ||
      (segs[0] === "items" && segs[2] === "claims") ||
      (segs[0] === "hosts" && segs.length === 1);
    try {
      const over = await throttled(db, request, anon ? "g" : "h",
        anon ? GUEST_WRITES_PER_MINUTE : HOST_WRITES_PER_MINUTE);
      if (over) return fail(429, "Too many changes too fast. Wait a minute and try again.");
    } catch {
      // A throttle-table failure must not take the app down.
    }
  }

  // The image upload carries raw bytes rather than JSON, so the body must not
  // be consumed here — the route reads it as an ArrayBuffer instead.
  const binary = segs[0] === "events" && segs[2] === "image" && method === "POST";

  let body = {};
  if (!binary && (method === "POST" || method === "PATCH")) {
    try {
      body = await request.json();
    } catch {
      body = {};
    }
  }

  try {
    // ---- health ---------------------------------------------------------
    if (segs[0] === "health" && method === "GET") {
      let dbOk = false;
      let dbError = null;
      try {
        await db.prepare("SELECT 1 AS ok").first();
        dbOk = true;
      } catch (e) {
        dbError = String(e && e.message ? e.message : e);
      }
      return json({ ok: true, db_bound: !!db, db_query: dbOk, db_error: dbError });
    }

    // ---- hosts ----------------------------------------------------------
    if (segs[0] === "hosts" && segs.length === 1 && method === "POST") {
      const id = uid();
      const hostKey = token(32);
      await db
        .prepare("INSERT INTO hosts (id, host_key, email, created_at) VALUES (?, ?, ?, ?)")
        .bind(id, hostKey, clean(body.email, 200), now())
        .run();
      // A host started from a browser the operator opted out of counting is
      // their own test, so it is kept out of the dashboard from the start.
      if (body.uncounted === true || isUncounted(request)) {
        try {
          await db.prepare("INSERT OR IGNORE INTO excluded_hosts (host_id, note) VALUES (?, 'uncounted browser')").bind(id).run();
        } catch {}
      }
      await logActivity(db, "host_started", id, null);
      return json({ host_key: hostKey });
    }

    if (segs[0] === "hosts" && segs.length === 2 && method === "GET") {
      const host = await hostByKey(db, segs[1]);
      if (!host) return fail(404, "That host link isn't valid.");
      const events = (
        await db
          .prepare(
            `SELECT e.*,
                    (SELECT COUNT(*) FROM items i WHERE i.event_id = e.id) AS item_count,
                    (SELECT COALESCE(SUM(i.qty_needed), 0) FROM items i WHERE i.event_id = e.id) AS qty_needed,
                    (SELECT COALESCE(SUM(c.qty_claimed), 0) FROM claims c
                       JOIN items i ON i.id = c.item_id WHERE i.event_id = e.id) AS qty_claimed
             FROM events e WHERE e.host_id = ? ORDER BY e.archived, e.created_at DESC`
          )
          .bind(host.id)
          .all()
      ).results;
      return json({ email: host.email, events });
    }

    if (segs[0] === "hosts" && segs[2] === "events" && method === "POST") {
      const host = await hostByKey(db, segs[1]);
      if (!host) return fail(404, "That host link isn't valid.");
      const id = uid();
      const created = await db
        .prepare(
          `INSERT INTO events (id, host_id, slug, title, when_text, starts_at, location, description, archived, theme, ask_temp, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM events WHERE host_id = ? AND archived = 0) < ?`
        )
        .bind(
          id,
          host.id,
          token(12),
          clean(body.title, 120) || "Untitled event",
          clean(body.when_text, 120),
          startsAt(body.starts_at),
          clean(body.location, 200),
          clean(body.description, 1000),
          themeKey(body.theme),
          body.ask_temp ? 1 : 0,
          now(),
          host.id,
          MAX_ACTIVE_EVENTS
        )
        .run();
      if (!wrote(created))
        return fail(409, `You have ${MAX_ACTIVE_EVENTS} active events. Archive one to add another.`);
      const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first();
      await logActivity(db, "event_created", host.id, id, event.theme || "forest");
      return json({ event });
    }

    // ---- events (host) --------------------------------------------------
    if (segs[0] === "events" && segs.length === 2) {
      const owned = await ownedEvent(db, segs[1], key);
      if (!owned) return fail(404, "Event not found.");

      if (method === "GET") {
        return json({ event: owned.event, items: await loadItems(db, owned.event.id) });
      }

      if (method === "PATCH") {
        const e = owned.event;
        const nextArchived = "archived" in body ? (body.archived ? 1 : 0) : e.archived;
        const reviving = e.archived === 1 && nextArchived === 0;
        // Coming back from the archive consumes an active slot, so the cap is
        // re-checked inside the write rather than before it.
        const updated = await db
          .prepare(
            `UPDATE events SET title = ?, when_text = ?, starts_at = ?, location = ?, description = ?, archived = ?, theme = ?, ask_temp = ?
             WHERE id = ?
               AND (? = 0 OR (SELECT COUNT(*) FROM events WHERE host_id = ? AND archived = 0) < ?)`
          )
          .bind(
            clean(body.title, 120) || e.title,
            "when_text" in body ? clean(body.when_text, 120) : e.when_text,
            "starts_at" in body ? startsAt(body.starts_at) : e.starts_at,
            "location" in body ? clean(body.location, 200) : e.location,
            "description" in body ? clean(body.description, 1000) : e.description,
            nextArchived,
            "theme" in body ? themeKey(body.theme) : e.theme,
            "ask_temp" in body ? (body.ask_temp ? 1 : 0) : e.ask_temp,
            e.id,
            reviving ? 1 : 0,
            owned.host.id,
            MAX_ACTIVE_EVENTS
          )
          .run();
        if (!wrote(updated))
          return fail(409, `That would put you over ${MAX_ACTIVE_EVENTS} active events. Archive another one first.`);
        const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(e.id).first();
        return json({ event });
      }

      if (method === "DELETE") {
        // Drop the stored image too, or deleting the event orphans it in
        // the bucket with nothing left pointing at it.
        if (owned.event.header_image && env.IMG) {
          try { await env.IMG.delete(objectKeyFor(owned.event.header_image)); } catch {}
        }
        await db.prepare("DELETE FROM claims WHERE item_id IN (SELECT id FROM items WHERE event_id = ?)").bind(owned.event.id).run();
        await db.prepare("DELETE FROM items WHERE event_id = ?").bind(owned.event.id).run();
        await db.prepare("DELETE FROM events WHERE id = ?").bind(owned.event.id).run();
        await logActivity(db, "event_deleted", owned.host.id, owned.event.id);
        return json({ ok: true });
      }
    }

    // ---- header image ---------------------------------------------------
    if (segs[0] === "events" && segs[2] === "image" && segs.length === 3) {
      const owned = await ownedEvent(db, segs[1], key);
      if (!owned) return fail(404, "Event not found.");
      if (!env.IMG) return fail(503, "Image storage isn't set up on this deployment yet.");
      const e = owned.event;

      if (method === "POST") {
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (!bytes.length) return fail(400, "No image arrived. Try again.");
        if (bytes.length > MAX_IMAGE_BYTES) return fail(413, "That image is too large.");
        if (!isJpeg(bytes)) return fail(415, "That isn't a JPEG. Pick a photo and try again.");
        const path = `/img/${e.id}/${token(10)}.jpg`;
        await env.IMG.put(objectKeyFor(path), bytes, {
          httpMetadata: { contentType: "image/jpeg" },
        });
        await db.prepare("UPDATE events SET header_image = ? WHERE id = ?").bind(path, e.id).run();
        // The old object is unreachable the moment the column changes, so it
        // goes now rather than accumulating on every replacement.
        if (e.header_image && e.header_image !== path) {
          try { await env.IMG.delete(objectKeyFor(e.header_image)); } catch {}
        }
        await logActivity(db, "photo_added", owned.host.id, e.id);
        return json({ event: { ...e, header_image: path } });
      }

      if (method === "DELETE") {
        if (e.header_image) {
          try { await env.IMG.delete(objectKeyFor(e.header_image)); } catch {}
        }
        await db.prepare("UPDATE events SET header_image = NULL WHERE id = ?").bind(e.id).run();
        return json({ event: { ...e, header_image: null } });
      }
    }

    // ---- items ----------------------------------------------------------
    if (segs[0] === "events" && segs[2] === "items" && method === "POST") {
      const owned = await ownedEvent(db, segs[1], key);
      if (!owned) return fail(404, "Event not found.");
      const incoming = Array.isArray(body.items) ? body.items : [body];
      const maxOrder = await db
        .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM items WHERE event_id = ?")
        .bind(owned.event.id)
        .first();
      let order = maxOrder.m;
      const stmts = [];
      for (const raw of incoming) {
        const name = clean(raw.name, 120);
        if (!name) continue;
        order += 1;
        stmts.push(
          db
            .prepare(
              `INSERT INTO items (id, event_id, name, qty_needed, host_note, sort_order, created_at)
               SELECT ?, ?, ?, ?, ?, ?, ?
               WHERE (SELECT COUNT(*) FROM items WHERE event_id = ?) < ?`
            )
            .bind(uid(), owned.event.id, name, qty(raw.qty_needed), clean(raw.host_note, 500), order, now(),
                  owned.event.id, MAX_ITEMS)
        );
      }
      if (!stmts.length) return fail(400, "Give the item a name.");
      const results = await db.batch(stmts);
      const added = results.reduce((n, r) => n + wrote(r), 0);
      if (added < stmts.length) {
        const room = await db
          .prepare("SELECT ? - COUNT(*) AS room FROM items WHERE event_id = ?")
          .bind(MAX_ITEMS, owned.event.id)
          .first();
        return fail(409, `A list holds ${MAX_ITEMS} items. ${added} added; room for ${Math.max(room.room, 0)} more.`);
      }
      await logActivity(db, "items_added", owned.host.id, owned.event.id, added);
      return json({ items: await loadItems(db, owned.event.id) });
    }

    if (segs[0] === "items" && segs.length === 2) {
      const item = await db.prepare("SELECT * FROM items WHERE id = ?").bind(segs[1]).first();
      if (!item) return fail(404, "Item not found.");
      const owned = await ownedEvent(db, item.event_id, key);
      if (!owned) return fail(404, "Item not found.");

      if (method === "PATCH") {
        const want = "qty_needed" in body ? qty(body.qty_needed, item.qty_needed) : item.qty_needed;
        // The new figure must cover what guests have already promised. Edits that
        // leave the number alone are always allowed, so a list can still be fixed
        // if it ever ends up over-claimed.
        const updated = await db
          .prepare(
            `UPDATE items SET name = ?, qty_needed = ?, host_note = ?, sort_order = ?
             WHERE id = ?
               AND (? >= (SELECT COALESCE(SUM(qty_claimed), 0) FROM claims WHERE item_id = items.id)
                    OR ? >= items.qty_needed)`
          )
          .bind(
            clean(body.name, 120) || item.name,
            want,
            "host_note" in body ? clean(body.host_note, 500) : item.host_note,
            "sort_order" in body ? parseInt(body.sort_order, 10) || item.sort_order : item.sort_order,
            item.id,
            want,
            want
          )
          .run();
        if (!wrote(updated)) {
          const taken = await db
            .prepare("SELECT COALESCE(SUM(qty_claimed), 0) AS n FROM claims WHERE item_id = ?")
            .bind(item.id)
            .first();
          return fail(409, `${taken.n} already claimed, so you can't need fewer than ${taken.n}.`);
        }
        return json({ items: await loadItems(db, item.event_id) });
      }

      if (method === "DELETE") {
        await db.prepare("DELETE FROM claims WHERE item_id = ?").bind(item.id).run();
        await db.prepare("DELETE FROM items WHERE id = ?").bind(item.id).run();
        return json({ items: await loadItems(db, item.event_id) });
      }
    }

    // ---- guest view -----------------------------------------------------
    if (segs[0] === "public" && segs.length === 2 && method === "GET") {
      const event = await db.prepare("SELECT * FROM events WHERE slug = ?").bind(segs[1]).first();
      if (!event) return fail(404, "This link doesn't point to an event.");
      return json({
        event: {
          id: event.id,
          title: event.title,
          when_text: event.when_text,
          starts_at: event.starts_at,
          location: event.location,
          description: event.description,
          archived: event.archived,
          theme: event.theme,
          header_image: event.header_image,
          ask_temp: event.ask_temp,
        },
        items: await loadItems(db, event.id, "guest"),
      });
    }

    // ---- claims (open to any guest) -------------------------------------
    if (segs[0] === "items" && segs[2] === "claims" && method === "POST") {
      const item = await db.prepare("SELECT * FROM items WHERE id = ?").bind(segs[1]).first();
      if (!item) return fail(404, "That item is no longer on the list.");
      const name = clean(body.guest_name, 80);
      if (!name) return fail(400, "Add your name so the host knows who's bringing it.");
      const want = qty(body.qty_claimed);
      // One statement: the row only lands if the quantity still fits and the item
      // is under its sign-up cap. Two guests racing for the last slot -> one 409.
      const claimed = await db
        .prepare(
          `INSERT INTO claims (id, item_id, guest_name, qty_claimed, guest_note,
                               dish_name, serve_temp, serves, note_to_host, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COALESCE(SUM(qty_claimed), 0) FROM claims WHERE item_id = ?) + ?
                 <= (SELECT qty_needed FROM items WHERE id = ?)
             AND (SELECT COUNT(*) FROM claims WHERE item_id = ?) < ?`
        )
        .bind(uid(), item.id, name, want, clean(body.guest_note, 500),
              clean(body.dish_name, 120), temp(body.serve_temp), serves(body.serves),
              clean(body.note_to_host, 500), now(),
              item.id, want, item.id, item.id, MAX_CLAIMS_PER_ITEM)
        .run();
      if (!wrote(claimed)) {
        const full = await db.prepare("SELECT COUNT(*) AS n FROM claims WHERE item_id = ?").bind(item.id).first();
        if (full.n >= MAX_CLAIMS_PER_ITEM)
          return fail(409, "This item already has as many sign-ups as it can hold.");
        const left = await remainingFor(db, item);
        return fail(409, left > 0
          ? `Only ${left} of these still ${left === 1 ? "needs" : "need"} bringing.`
          : "Someone just claimed the last one.");
      }
      const ev = await db.prepare("SELECT host_id FROM events WHERE id = ?").bind(item.event_id).first();
      await logActivity(db, "signup", ev && ev.host_id, item.event_id, want);
      return json({ items: await loadItems(db, item.event_id, "guest") });
    }

    if (segs[0] === "claims" && segs.length === 2) {
      const claim = await db.prepare("SELECT * FROM claims WHERE id = ?").bind(segs[1]).first();
      if (!claim) return fail(404, "That sign-up was already removed.");
      const item = await db.prepare("SELECT * FROM items WHERE id = ?").bind(claim.item_id).first();
      if (!item) return fail(410, "The host removed that item.");

      if (method === "PATCH") {
        const want = "qty_claimed" in body ? qty(body.qty_claimed, claim.qty_claimed) : claim.qty_claimed;
        // Everyone else's total plus the new figure must still fit.
        const updated = await db
          .prepare(
            `UPDATE claims SET guest_name = ?, qty_claimed = ?, guest_note = ?,
                               dish_name = ?, serve_temp = ?, serves = ?, note_to_host = ?
             WHERE id = ?
               AND (SELECT COALESCE(SUM(qty_claimed), 0) FROM claims other
                    WHERE other.item_id = claims.item_id AND other.id <> claims.id) + ?
                   <= (SELECT qty_needed FROM items WHERE id = claims.item_id)`
          )
          .bind(
            clean(body.guest_name, 80) || claim.guest_name,
            want,
            "guest_note" in body ? clean(body.guest_note, 500) : claim.guest_note,
            "dish_name" in body ? clean(body.dish_name, 120) : claim.dish_name,
            "serve_temp" in body ? temp(body.serve_temp) : claim.serve_temp,
            "serves" in body ? serves(body.serves) : claim.serves,
            "note_to_host" in body ? clean(body.note_to_host, 500) : claim.note_to_host,
            claim.id,
            want
          )
          .run();
        if (!wrote(updated)) {
          const room = await remainingFor(db, item, claim.id);
          return fail(409, `Only ${room} of these still ${room === 1 ? "needs" : "need"} bringing.`);
        }
        return json({ items: await loadItems(db, item.event_id, "guest") });
      }

      if (method === "DELETE") {
        await db.prepare("DELETE FROM claims WHERE id = ?").bind(claim.id).run();
        const ev = await db.prepare("SELECT host_id FROM events WHERE id = ?").bind(item.event_id).first();
        await logActivity(db, "signup_removed", ev && ev.host_id, item.event_id);
        return json({ items: await loadItems(db, item.event_id, "guest") });
      }
    }

    return fail(404, "No such endpoint.");
  } catch (err) {
    const ref = uid().slice(0, 8);
    console.error(`[${ref}] ${method} ${url.pathname}`, err && err.stack ? err.stack : err);
    return fail(500, `Something broke on the server (ref ${ref}). Try again.`);
  }
}
