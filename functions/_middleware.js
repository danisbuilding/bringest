// Splits traffic by hostname. bringest.com and every other host pass straight
// through untouched, except that the dashboard's files are hidden from them.
// gossip.bringest.com serves only the dashboard, and only to a request that
// carries a valid Cloudflare Access token for an allowed email.

import { GOSSIP_HOST, verifyAccess, gossipStats } from "../lib/gossip.js";

const deny = (status, text) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (url.hostname !== GOSSIP_HOST) {
    // The dashboard page exists as a static file, so it must not be reachable
    // around Access by asking for it on the main domain.
    if (url.pathname === "/gossip" || url.pathname.startsWith("/gossip/")) return deny(404, "Not found");
    return context.next();
  }

  const email = await verifyAccess(request, env);
  if (!email) return deny(403, "Forbidden");

  if (url.pathname.startsWith("/fonts/")) return context.next();

  if (url.pathname === "/stats" && request.method === "GET") {
    if (!env.DB) return deny(503, "Database not bound");
    const data = await gossipStats(env.DB, url.searchParams.get("range") || "all");
    return new Response(JSON.stringify(data), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (url.pathname === "/" && request.method === "GET") {
    const page = await env.ASSETS.fetch(new URL("/gossip/", url));
    const res = new Response(page.body, page);
    res.headers.set("cache-control", "no-store");
    return res;
  }

  return deny(404, "Not found");
}
