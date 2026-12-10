// Gossip — the operator dashboard at gossip.bringest.com.
//
// Served by functions/_middleware.js, only on that hostname, and only to a
// request carrying a valid Cloudflare Access token for an allowed email. Every
// figure it returns is an aggregate: no titles, names, notes, keys or paths.

// Filled in from the Access application once it exists. Until both are set,
// every request to the dashboard is refused, so it can never be open.
export const ACCESS_TEAM_DOMAIN = "polished-night-9763.cloudflareaccess.com";
export const ACCESS_AUD = "39687c254fb8ca6a125e58aa42a6c7e45ef9b21e719bcb6a7da98ee65e428a7a";
export const ALLOWED_EMAILS = ["code@danielstringer.com"];
// Access service tokens allowed through, by Client ID (it arrives as the
// token's common_name). Used by the Gossip agent, which reads /stats each
// morning. Empty means no machine can get in.
export const ALLOWED_SERVICE_TOKENS = [];

export const GOSSIP_HOST = "gossip.bringest.com";

/* ---- Access token check ------------------------------------------------- */

const b64url = (s) => {
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

let certCache = { at: 0, team: "", keys: [] };

async function accessKeys(team, force) {
  if (!force && certCache.team === team && Date.now() - certCache.at < 3600e3) return certCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const { keys } = await res.json();
  certCache = { at: Date.now(), team, keys: keys || [] };
  return certCache.keys;
}

function tokenFrom(request) {
  const header = request.headers.get("cf-access-jwt-assertion");
  if (header) return header;
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? m[1] : null;
}

// Returns the signed-in email (or "service:<client id>" for an allowed service
// token), or null. Fails closed on anything unexpected.
export async function verifyAccess(request, env = {}) {
  const team = env.ACCESS_TEAM_DOMAIN || ACCESS_TEAM_DOMAIN;
  const aud = env.ACCESS_AUD || ACCESS_AUD;
  if (!team || !aud) return null;
  const jwt = tokenFrom(request);
  if (!jwt) return null;
  try {
    const [h, p, sig] = jwt.split(".");
    if (!h || !p || !sig) return null;
    const header = b64urlJson(h);
    const claims = b64urlJson(p);
    if (header.alg !== "RS256") return null;
    if (claims.iss !== `https://${team}`) return null;
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes(aud)) return null;
    if (!claims.exp || claims.exp * 1000 < Date.now()) return null;
    let jwk = (await accessKeys(team)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await accessKeys(team, true)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
    );
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(`${h}.${p}`)
    );
    if (!ok) return null;
    const email = String(claims.email || "").toLowerCase();
    if (email) return ALLOWED_EMAILS.includes(email) ? email : null;
    const service = String(claims.common_name || "");
    const services = env.ALLOWED_SERVICE_TOKENS
      ? String(env.ALLOWED_SERVICE_TOKENS).split(",").map((x) => x.trim()).filter(Boolean)
      : ALLOWED_SERVICE_TOKENS;
    return service && services.includes(service) ? `service:${service}` : null;
  } catch {
    return null;
  }
}

/* ---- figures ------------------------------------------------------------ */

const RANGES = { "24h": 1, "7d": 7, "30d": 30 };
// The dashboard starts when visitors started being counted, so every step of
// the funnel covers the same window. Older rows stay in the database; move
// this date back to show them again.
export const COUNTING_FROM = "2026-11-29T00:00:00.000Z"; // Nov 28, 6 pm Mexico City
// Hosts the owner marked as tests are left out of every figure built from the
// database. Traffic figures can't be filtered this way, since a visit is not
// tied to a host.
const REAL = "COALESCE(host_id, '') NOT IN (SELECT host_id FROM excluded_hosts)";
const THRESHOLDS = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25] };
const STEPS = { lcp: 100, inp: 8, cls: 0.01 };

const pct = (a, b) => (b ? a / b : null);

function dayList(fromDay, toDay) {
  const out = [];
  const d = new Date(`${fromDay}T00:00:00Z`);
  const end = new Date(`${toDay}T00:00:00Z`);
  while (d <= end && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// The funnel's database steps from a given moment on.
async function funnelFrom(db, sinceIso) {
  const one = async (sql, ...args) => (await db.prepare(sql).bind(...args).first()) || {};
  const cohort = `SELECT event_id, host_id FROM activity_log
                  WHERE kind = 'event_created' AND at >= ? AND ${REAL}`;
  const [started, newHosts, events, withItems, activated] = await Promise.all([
    one(`SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'host_started' AND at >= ? AND ${REAL}`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM (SELECT host_id, MIN(at) AS first FROM activity_log
         WHERE kind = 'event_created' AND ${REAL} GROUP BY host_id) WHERE first >= ?`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM (${cohort})`, sinceIso),
    one(`SELECT COUNT(DISTINCT c.event_id) AS n FROM (${cohort}) c
         JOIN activity_log a ON a.event_id = c.event_id AND a.kind = 'items_added'`, sinceIso),
    one(`SELECT COUNT(DISTINCT c.event_id) AS n FROM (${cohort}) c
         JOIN activity_log a ON a.event_id = c.event_id AND a.kind = 'signup'`, sinceIso),
  ]);
  return {
    started: started.n || 0, newHosts: newHosts.n || 0, events: events.n || 0,
    withItems: withItems.n || 0, activated: activated.n || 0,
  };
}

export async function gossipStats(db, rangeKey = "all", { countingFrom = COUNTING_FROM } = {}) {
  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const days = RANGES[rangeKey];
  const range = days ? rangeKey : "all";
  const asked = days ? new Date(nowMs - days * 864e5).toISOString() : "0000";
  const sinceIso = asked > countingFrom ? asked : countingFrom;
  const sinceDay = sinceIso.slice(0, 10);

  const one = async (sql, ...args) => (await db.prepare(sql).bind(...args).first()) || {};
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results || [];

  // Events created in range, with what happened to each one since.
  const cohort = `SELECT event_id, host_id FROM activity_log
                  WHERE kind = 'event_created' AND at >= ? AND ${REAL}`;

  const [
    reach, views, started, newHosts, events, withItems, activated, signups, removed,
    guestReach, guests, fill, repeat, noEvent, dated, photos,
  ] = await Promise.all([
    one("SELECT COUNT(DISTINCT vid) AS n FROM visitor_days WHERE day >= ?", sinceDay),
    one("SELECT COALESCE(SUM(n), 0) AS n FROM page_views WHERE day >= ?", sinceDay),
    one(`SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'host_started' AND at >= ? AND ${REAL}`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM (SELECT host_id, MIN(at) AS first FROM activity_log
         WHERE kind = 'event_created' AND ${REAL} GROUP BY host_id) WHERE first >= ?`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM (${cohort})`, sinceIso),
    one(`SELECT COUNT(DISTINCT c.event_id) AS n FROM (${cohort}) c
         JOIN activity_log a ON a.event_id = c.event_id AND a.kind = 'items_added'`, sinceIso),
    one(`SELECT COUNT(DISTINCT c.event_id) AS n FROM (${cohort}) c
         JOIN activity_log a ON a.event_id = c.event_id AND a.kind = 'signup'`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'signup' AND at >= ? AND ${REAL}`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM activity_log WHERE kind = 'signup_removed' AND at >= ? AND ${REAL}`, sinceIso),
    one("SELECT COUNT(DISTINCT vid) AS n FROM visitor_days WHERE kind = 'guest' AND day >= ?", sinceDay),
    // A guest is a name on one event's list; the same name on two lists is two.
    one(`SELECT COUNT(DISTINCT i.event_id || '|' || lower(trim(c.guest_name))) AS n
         FROM claims c JOIN items i ON i.id = c.item_id JOIN events e ON e.id = i.event_id
         WHERE e.created_at >= ? AND e.host_id NOT IN (SELECT host_id FROM excluded_hosts)`, sinceIso),
    one(`SELECT COALESCE(SUM(i.qty_needed), 0) AS need,
                COALESCE(SUM((SELECT COALESCE(SUM(qty_claimed), 0) FROM claims c WHERE c.item_id = i.id)), 0) AS got
         FROM items i JOIN events e ON e.id = i.event_id
         WHERE e.created_at >= ? AND e.host_id NOT IN (SELECT host_id FROM excluded_hosts)`, sinceIso),
    one(`SELECT COUNT(*) AS hosts, COALESCE(SUM(n >= 2), 0) AS repeat FROM (
           SELECT host_id, COUNT(*) AS n, MIN(at) AS first FROM activity_log
           WHERE kind = 'event_created' AND ${REAL} GROUP BY host_id) WHERE first >= ?`, countingFrom),
    one(`SELECT COUNT(*) AS n FROM activity_log s WHERE s.kind = 'host_started' AND s.at >= ? AND ${REAL}
           AND NOT EXISTS (SELECT 1 FROM activity_log e WHERE e.kind = 'event_created' AND e.host_id = s.host_id)`, sinceIso),
    one(`SELECT COUNT(*) AS n FROM events WHERE starts_at IS NOT NULL AND created_at >= ?
           AND host_id NOT IN (SELECT host_id FROM excluded_hosts)`, sinceIso),
    one(`SELECT COUNT(DISTINCT c.event_id) AS n FROM (${cohort}) c
         JOIN activity_log a ON a.event_id = c.event_id AND a.kind = 'photo_added'`, sinceIso),
  ]);

  const [themes, sources, kinds, vitalRows, api, log, firstDay, countries, cities] = await Promise.all([
    all(`SELECT COALESCE(detail, 'forest') AS theme, COUNT(*) AS n FROM activity_log
         WHERE kind = 'event_created' AND at >= ? AND ${REAL} GROUP BY theme ORDER BY n DESC`, sinceIso),
    all("SELECT ref, SUM(n) AS n FROM page_views WHERE day >= ? GROUP BY ref ORDER BY n DESC LIMIT 6", sinceDay),
    all("SELECT kind, SUM(n) AS n FROM page_views WHERE day >= ? GROUP BY kind ORDER BY n DESC", sinceDay),
    all("SELECT metric, b, SUM(n) AS n FROM vitals WHERE day >= ? GROUP BY metric, b ORDER BY metric, b", sinceDay),
    one("SELECT COALESCE(SUM(total), 0) AS total, COALESCE(SUM(errors), 0) AS errors FROM api_daily WHERE day >= ?", sinceDay),
    all(`SELECT at, kind, detail FROM activity_log WHERE at >= ? AND ${REAL} ORDER BY at DESC, id DESC LIMIT 100`, sinceIso),
    one(`SELECT MIN(d) AS d FROM (
           SELECT MIN(substr(at, 1, 10)) AS d FROM activity_log
           UNION ALL SELECT MIN(day) FROM visitor_days)`),
    // Each visitor once per place. Visits from before places were recorded
    // have no country and show as unknown.
    all(`SELECT country, COUNT(DISTINCT vid) AS n FROM visitor_days WHERE day >= ?
         GROUP BY country ORDER BY n DESC, country LIMIT 12`, sinceDay),
    all(`SELECT country, region, city, COUNT(DISTINCT vid) AS n FROM visitor_days
         WHERE day >= ? AND city IS NOT NULL
         GROUP BY country, region, city ORDER BY n DESC, city LIMIT 12`, sinceDay),
  ]);

  // Visitors have only been counted since the counter went live, so anything
  // divided by visitors uses hosts and events from that same window.
  const counting = await one("SELECT MIN(day) AS d FROM visitor_days");
  const countingSince = counting.d ? `${counting.d}T00:00:00.000Z` : null;
  const convFrom = countingSince && countingSince > sinceIso ? countingSince : sinceIso;
  const conv = countingSince
    ? { since: convFrom > sinceIso ? counting.d : null, visitors: reach.n || 0, ...(await funnelFrom(db, convFrom)) }
    : null;

  // Daily series across the range.
  const fromDay = days ? sinceDay : [firstDay.d || today, sinceDay].sort().pop();
  const [dVisitors, dActivity, dNewHosts] = await Promise.all([
    all("SELECT day, COUNT(DISTINCT vid) AS n FROM visitor_days WHERE day >= ? GROUP BY day", fromDay),
    all(`SELECT substr(at, 1, 10) AS day, kind, COUNT(*) AS n FROM activity_log
         WHERE at >= ? AND kind IN ('host_started', 'event_created', 'signup') AND ${REAL}
         GROUP BY day, kind`, fromDay),
    // A new host is counted on the day of their first event.
    all(`SELECT substr(first, 1, 10) AS day, COUNT(*) AS n FROM (
           SELECT host_id, MIN(at) AS first FROM activity_log
           WHERE kind = 'event_created' AND ${REAL} GROUP BY host_id)
         WHERE first >= ? GROUP BY day`, fromDay),
  ]);
  const series = dayList(fromDay, today).map((day) => {
    const act = (k) => (dActivity.find((r) => r.day === day && r.kind === k) || {}).n || 0;
    return {
      day,
      visitors: (dVisitors.find((r) => r.day === day) || {}).n || 0,
      started: act("host_started"),
      events: act("event_created"),
      newHosts: (dNewHosts.find((r) => r.day === day) || {}).n || 0,
      signups: act("signup"),
    };
  });

  // p75 and share rated good, per vital, from the histograms.
  const vitals = {};
  for (const metric of ["lcp", "inp", "cls"]) {
    const rows = vitalRows.filter((r) => r.metric === metric);
    const total = rows.reduce((n, r) => n + r.n, 0);
    if (!total) { vitals[metric] = null; continue; }
    const [goodMax, poorMin] = THRESHOLDS[metric];
    let seen = 0, p75 = null, good = 0, poor = 0;
    for (const r of rows) {
      const value = r.b * STEPS[metric];
      seen += r.n;
      if (p75 === null && seen >= total * 0.75) p75 = value;
      if (value <= goodMax) good += r.n; else if (value > poorMin) poor += r.n;
    }
    vitals[metric] = { p75, samples: total, good: good / total, ok: (total - good - poor) / total, poor: poor / total };
  }

  // Calls from people's AI agents through bringest.com/mcp (JBond).
  const agentRows = await all(
    "SELECT tool, ok, SUM(n) AS n FROM agent_calls WHERE day >= ? GROUP BY tool, ok", sinceDay
  ).catch(() => []);
  const agents = {
    calls: agentRows.reduce((a, r) => a + r.n, 0),
    errors: agentRows.filter((r) => !r.ok).reduce((a, r) => a + r.n, 0),
    events: agentRows.filter((r) => r.ok && r.tool === "create_event").reduce((a, r) => a + r.n, 0),
  };

  const viewsTotal = views.n || 0;
  return {
    range,
    generated: new Date(nowMs).toISOString(),
    countingFrom,
    reach: {
      visitors: reach.n || 0,
      views: viewsTotal,
      byKind: kinds,
      sources: sources.map((r) => ({ ref: r.ref || "direct", n: r.n, share: pct(r.n, viewsTotal) })),
      countries: countries.map((r) => ({ country: r.country || null, n: r.n, share: pct(r.n, reach.n || 0) })),
      cities: cities.map((r) => ({ country: r.country || null, region: r.region || null, city: r.city, n: r.n, share: pct(r.n, reach.n || 0) })),
    },
    funnel: {
      visitors: reach.n || 0,
      started: started.n || 0,
      newHosts: newHosts.n || 0,
      events: events.n || 0,
      withItems: withItems.n || 0,
      activated: activated.n || 0,
    },
    // Same steps restricted to the window in which visitors were counted, or
    // null before the first visitor. conv.since is set when that window is
    // shorter than the range asked for.
    conv,
    guests: {
      views: (kinds.find((k) => k.kind === "guest") || {}).n || 0,
      visitors: guestReach.n || 0,
      signups: signups.n || 0,
      removed: removed.n || 0,
      guests: guests.n || 0,
      need: fill.need || 0,
      got: fill.got || 0,
    },
    hosts: {
      withEvents: repeat.hosts || 0,
      repeat: repeat.repeat || 0,
      startedNoEvent: noEvent.n || 0,
      dated: dated.n || 0,
      photos: photos.n || 0,
      themes,
    },
    speed: { vitals, api: { total: api.total || 0, errors: api.errors || 0 } },
    agents,
    series,
    log,
  };
}
