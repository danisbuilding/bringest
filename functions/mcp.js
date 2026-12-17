// Bringest's MCP server: the first JBond instance, at bringest.com/mcp.
// Host tools need the host link; guest tools need only the guest link.
//
// The JBond core (lib/jbond.js) speaks the protocol; this file is only the
// Bringest part: four host-side tools and an analytics adapter. Every tool goes
// through the real API handler, so caps, validation, the guest/host column
// split and the activity log all apply exactly as they do on the website.
//
// The host link is the only credential, as everywhere in Bringest. It is
// returned once, by create_event when that call starts a new host, and never
// echoed by any later response.

import { handleMcp, ToolError } from "../lib/jbond.js";
import { onRequest as api } from "./api/[[path]].js";

const THEMES = ["forest", "teal", "ocean", "indigo", "plum", "oxblood", "chocolate", "charcoal", "burnt"];

/* ---- host links ------------------------------------------------------- */

// Accepts what a person would paste: a full link, a path, or the bare key, with
// or without an event id after it.
export function parseHostLink(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/\/h\/([a-z0-9]{16,64})(?:\/([a-z0-9]{8,32}))?/i);
  if (m) return { key: m[1], eventId: m[2] || null };
  if (/^[a-z0-9]{16,64}$/i.test(s)) return { key: s, eventId: null };
  return null;
}

async function shortHash(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(d.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---- calling the real API --------------------------------------------- */

const ERROR_CODES = { 400: "bad_request", 404: "not_found", 409: "conflict", 413: "too_large", 429: "rate_limited" };

// Agent traffic gets its own throttle buckets: per host key when there is one,
// per address otherwise, so it never shares a budget with people on the site.
async function api_(ctx, method, path, { key, body, bucket: forced } = {}) {
  const origin = new URL(ctx.request.url).origin;
  const ip = ctx.request.headers.get("cf-connecting-ip") || "unknown";
  const bucket = forced || (key ? `jbond:k:${await shortHash(key)}` : `jbond:ip:${ip}`);
  const request = new Request(`${origin}/api/${path}${key ? `?key=${encodeURIComponent(key)}` : ""}`, {
    method,
    headers: { "cf-connecting-ip": bucket, "content-type": "application/json", "user-agent": "jbond" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await api({
    request,
    env: ctx.env,
    params: { path: path.split("/").filter(Boolean) },
    waitUntil: ctx.waitUntil,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status >= 500) throw new Error(`api ${res.status}`);
  if (res.status >= 400) throw new ToolError(ERROR_CODES[res.status] || "bad_request", data.error || "That didn't work.");
  return data;
}

const links = (ctx) => {
  const origin = new URL(ctx.request.url).origin;
  return {
    guest: (slug) => `${origin}/e/${slug}`,
    host: (key) => `${origin}/h/${key}`,
    editor: (key, eventId) => `${origin}/h/${key}/${eventId}`,
  };
};

function needLink(args) {
  const parsed = parseHostLink(args.host_link);
  if (!parsed) {
    throw new ToolError("bad_link", "That isn't a Bringest host link. It looks like https://bringest.com/h/… — ask the person for the link they saved when they made the event.");
  }
  return parsed;
}

// Guest links are /e/<12-character slug>. Accepts the full link or the slug.
export function parseGuestLink(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/\/e\/([a-z0-9]{8,32})/i);
  if (m) return m[1];
  if (/^[a-z0-9]{8,32}$/i.test(s)) return s;
  return null;
}

function needGuestLink(args) {
  const slug = parseGuestLink(args.guest_link);
  if (!slug) {
    throw new ToolError("bad_link", "That isn't a Bringest guest link. It looks like https://bringest.com/e/… — ask the person for the link the host shared.");
  }
  return slug;
}

// Guest writes over MCP are throttled per event, so one busy event can't use
// up the budget of every other agent user behind the same platform address.
const guestBucket = async (slug) => `jbond:g:${await shortHash(slug)}`;

function findItem(items, name) {
  const norm = (t) => String(t).trim().toLowerCase();
  const matches = items.filter((i) => norm(i.name) === norm(name));
  if (matches.length === 1) return matches[0];
  const names = items.map((i) => i.name).join(", ");
  if (!matches.length) throw new ToolError("not_found", `No item called "${name}" on this list. The list has: ${names}.`);
  throw new ToolError("ambiguous", `More than one item is called "${name}"; sign up on the guest page instead.`);
}

// Which event a call is about: the id in the link, then event_id, then the
// host's only active event. With several and no id, ask rather than guess.
async function pickEvent(ctx, key, linkEventId, eventId) {
  const id = linkEventId || eventId;
  if (id) {
    if (!/^[a-z0-9]{8,32}$/i.test(String(id))) throw new ToolError("bad_arguments", "That event_id isn't valid. Call list_events to get the right one.");
    return String(id);
  }
  const { events } = await api_(ctx, "GET", `hosts/${key}`);
  const active = events.filter((e) => !e.archived);
  if (active.length === 1) return active[0].id;
  if (!active.length) throw new ToolError("not_found", "This host link has no active events. Use create_event to make one.");
  throw new ToolError("which_event", "This host link has several events. Call list_events and pass the event_id of the one you mean.");
}

// Items arrive as plain names or as objects; both become what the API takes.
function normaliseItems(items) {
  return (items || [])
    .map((it) => (typeof it === "string" ? { name: it } : it || {}))
    .filter((it) => typeof it.name === "string" && it.name.trim())
    .map((it) => ({ name: it.name, qty_needed: it.qty_needed, host_note: it.host_note }));
}

// Guests see when_text, not starts_at. If the agent gave only a date, write the
// line a host would have typed, so the guest page doesn't show no date at all.
export function whenTextFor(startsAt) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(startsAt || "");
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  if (m[4] === undefined) return day;
  const h = +m[4];
  const time = `${h % 12 || 12}${m[5] === "00" ? "" : ":" + m[5]} ${h < 12 ? "AM" : "PM"}`;
  return `${day}, ${time}`;
}

function itemSummary(items, withClaims) {
  return items.map((i) => {
    const claimed = i.claims.reduce((n, c) => n + c.qty_claimed, 0);
    return {
      name: i.name,
      needed: i.qty_needed,
      claimed,
      still_needed: Math.max(0, i.qty_needed - claimed),
      ...(i.host_note ? { host_note: i.host_note } : {}),
      ...(withClaims
        ? {
            sign_ups: i.claims.map((c) => ({
              guest: c.guest_name,
              qty: c.qty_claimed,
              ...(c.dish_name ? { dish: c.dish_name } : {}),
              ...(c.serve_temp ? { served: c.serve_temp } : {}),
              ...(c.serves ? { serves: c.serves } : {}),
              ...(c.guest_note ? { note: c.guest_note } : {}),
              ...(c.note_to_host ? { private_note_to_host: c.note_to_host } : {}),
            })),
          }
        : {}),
    };
  });
}

const eventFields = (e) => ({
  event_id: e.id,
  title: e.title,
  ...(e.when_text ? { when: e.when_text } : {}),
  ...(e.starts_at ? { starts_at: e.starts_at } : {}),
  ...(e.location ? { location: e.location } : {}),
  ...(e.description ? { description: e.description } : {}),
  archived: !!e.archived,
});

/* ---- tools ------------------------------------------------------------ */

const ITEM_SCHEMA = {
  type: "array",
  description: "What guests can sign up to bring. Plain names (\"Green salad\") or objects with name, qty_needed (how many people should bring one, default 1) and host_note.",
  items: {
    anyOf: [
      { type: "string" },
      {
        type: "object",
        properties: {
          name: { type: "string" },
          qty_needed: { type: "integer", minimum: 1, maximum: 99 },
          host_note: { type: "string" },
        },
        required: ["name"],
      },
    ],
  },
};

const HOST_LINK = {
  type: "string",
  description: "The host link the person saved, like https://bringest.com/h/…; a link that ends in an event id also picks the event.",
};

export const tools = [
  {
    name: "create_event",
    title: "Create a potluck",
    description:
      "Use when the person wants to set up a potluck, shared meal or any gathering where guests sign up to bring things. " +
      "Creates the event and its list in one step. Returns a guest_link to share with guests and, unless host_link was given, " +
      "a new host_link: the only way to manage the event, with no account and no recovery, so tell the person to save it. " +
      "Pass host_link to add the event to a host the person already has.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Event name, e.g. \"Friendsgiving\"." },
        starts_at: { type: "string", description: "Local date or date and time at the event, no time zone: YYYY-MM-DD or YYYY-MM-DDTHH:MM." },
        when_text: { type: "string", description: "How the date reads to guests, e.g. \"Sat, Dec 13, 7 PM\". Written from starts_at if left out." },
        location: { type: "string" },
        description: { type: "string", description: "A short note for everyone on the list." },
        theme: { type: "string", enum: THEMES, description: "Colour of the page. Default forest." },
        items: ITEM_SCHEMA,
        host_link: { ...HOST_LINK, description: "Optional. An existing host link, to keep all of a person's events under one link." },
      },
      required: ["title"],
    },
    async handler(args, ctx) {
      const L = links(ctx);
      let key;
      let isNewHost = false;
      if (args.host_link) {
        key = needLink(args).key;
      } else {
        key = (await api_(ctx, "POST", "hosts", { body: {} })).host_key;
        isNewHost = true;
      }
      const startsAt = args.starts_at || null;
      const { event } = await api_(ctx, "POST", `hosts/${key}/events`, {
        body: {
          title: args.title,
          starts_at: startsAt,
          when_text: args.when_text || whenTextFor(startsAt),
          location: args.location,
          description: args.description,
          theme: args.theme,
        },
      });
      const items = normaliseItems(args.items);
      let list = [];
      let itemsError = null;
      if (items.length) {
        try {
          list = (await api_(ctx, "POST", `events/${event.id}/items`, { key, body: { items } })).items;
        } catch (err) {
          if (!(err instanceof ToolError)) throw err;
          itemsError = err.message;
        }
      }
      return {
        event: eventFields(event),
        items: itemSummary(list, false),
        guest_link: L.guest(event.slug),
        ...(isNewHost
          ? {
              host_link: L.host(key),
              event_editor_link: L.editor(key, event.id),
              save_the_host_link:
                "Tell the person to save host_link somewhere safe. It is the only way to edit this event or see sign-ups; there is no account and no recovery.",
            }
          : {}),
        ...(itemsError ? { items_not_added: itemsError } : {}),
      };
    },
  },
  {
    name: "add_items",
    title: "Add to a potluck list",
    description:
      "Use when the person wants more things on an existing event's list. Needs their host link. " +
      "Returns the full list with how many of each are still needed, and the guest_link.",
    inputSchema: {
      type: "object",
      properties: {
        host_link: HOST_LINK,
        event_id: { type: "string", description: "Which event, from list_events. Not needed if the host link ends in an event id or the host has one active event." },
        items: ITEM_SCHEMA,
      },
      required: ["host_link", "items"],
    },
    async handler(args, ctx) {
      const { key, eventId: linkEvent } = needLink(args);
      const eventId = await pickEvent(ctx, key, linkEvent, args.event_id);
      const items = normaliseItems(args.items);
      if (!items.length) throw new ToolError("bad_arguments", "Give at least one item with a name.");
      const { items: list } = await api_(ctx, "POST", `events/${eventId}/items`, { key, body: { items } });
      const { event } = await api_(ctx, "GET", `events/${eventId}`, { key });
      return { event: eventFields(event), items: itemSummary(list, false), guest_link: links(ctx).guest(event.slug) };
    },
  },
  {
    name: "remove_item",
    title: "Remove from a potluck list",
    description:
      "Use when the person wants items taken off an event's list. Needs their host link. Name the items as they appear on the list. " +
      "Only items nobody has signed up for are removed; an item with sign-ups is kept and reported, and the person removes it on the host page, " +
      "so a guest's sign-up never disappears without the host seeing it. Returns what was removed, what was kept and why, and the list after.",
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        host_link: HOST_LINK,
        event_id: { type: "string", description: "Which event, from list_events. Not needed if the host link ends in an event id or the host has one active event." },
        items: { type: "array", items: { type: "string" }, description: "Names of the items to remove, as they appear on the list." },
      },
      required: ["host_link", "items"],
    },
    async handler(args, ctx) {
      const { key, eventId: linkEvent } = needLink(args);
      const eventId = await pickEvent(ctx, key, linkEvent, args.event_id);
      const wanted = args.items.filter((n) => typeof n === "string" && n.trim());
      if (!wanted.length) throw new ToolError("bad_arguments", "Name at least one item to remove.");
      const { event, items } = await api_(ctx, "GET", `events/${eventId}`, { key });
      const norm = (t) => t.trim().toLowerCase();
      const removed = [];
      const kept = [];
      let list = items;
      for (const name of wanted) {
        const matches = items.filter((i) => norm(i.name) === norm(name));
        if (!matches.length) { kept.push({ name, reason: "Not on the list." }); continue; }
        if (matches.length > 1) { kept.push({ name, reason: "More than one item has this name; remove it on the host page." }); continue; }
        const item = matches[0];
        if (item.claims.length) {
          const who = item.claims.map((c) => c.guest_name).join(", ");
          kept.push({ name: item.name, reason: `Signed up for by ${who}; remove it on the host page if you're sure.` });
          continue;
        }
        // The API deletes an item's sign-ups along with it. The check above
        // runs just before, so the only way to lose one is a guest signing up
        // in the same instant; acceptable for a list this size.
        list = (await api_(ctx, "DELETE", `items/${item.id}`, { key })).items;
        removed.push(item.name);
      }
      return {
        event: eventFields(event),
        removed,
        ...(kept.length ? { kept } : {}),
        items: itemSummary(list, false),
      };
    },
  },
  {
    name: "get_event",
    title: "See a potluck's sign-ups",
    description:
      "Use when the person asks who's bringing what, what's still needed, or anything about one of their events. Needs their host link. " +
      "Returns the event, every item with its sign-ups (including private notes guests left for the host), and the guest_link.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        host_link: HOST_LINK,
        event_id: { type: "string", description: "Which event, from list_events. Not needed if the host link ends in an event id or the host has one active event." },
      },
      required: ["host_link"],
    },
    async handler(args, ctx) {
      const { key, eventId: linkEvent } = needLink(args);
      const eventId = await pickEvent(ctx, key, linkEvent, args.event_id);
      const { event, items } = await api_(ctx, "GET", `events/${eventId}`, { key });
      const summary = itemSummary(items, true);
      return {
        event: eventFields(event),
        totals: {
          items: summary.length,
          needed: summary.reduce((n, i) => n + i.needed, 0),
          claimed: summary.reduce((n, i) => n + Math.min(i.claimed, i.needed), 0),
        },
        items: summary,
        guest_link: links(ctx).guest(event.slug),
      };
    },
  },
  {
    name: "list_events",
    title: "List a host's potlucks",
    description:
      "Use when the person has several events, or asks what events they have. Needs their host link. " +
      "Returns each event's id, date, how much of its list is claimed, and its guest_link; pass event_id to get_event or add_items.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { host_link: HOST_LINK },
      required: ["host_link"],
    },
    async handler(args, ctx) {
      const { key } = needLink(args);
      const { events } = await api_(ctx, "GET", `hosts/${key}`);
      const L = links(ctx);
      return {
        events: events.map((e) => ({
          ...eventFields(e),
          items: e.item_count,
          needed: e.qty_needed,
          claimed: e.qty_claimed,
          guest_link: L.guest(e.slug),
        })),
      };
    },
  },

  /* ---- guest tools: need only the guest link ---- */

  {
    name: "get_guest_list",
    title: "See a potluck as a guest",
    description:
      "Use when the person was invited to a potluck and has its guest link (bringest.com/e/…), not the host link: " +
      "to see what's needed, who's bringing what, or before signing up. Returns the event and every item with its public sign-ups.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { guest_link: { type: "string", description: "The guest link the host shared, like https://bringest.com/e/…" } },
      required: ["guest_link"],
    },
    async handler(args, ctx) {
      const slug = needGuestLink(args);
      const { event, items } = await api_(ctx, "GET", `public/${slug}`);
      const summary = items.map((i) => {
        const claimed = i.claims.reduce((n, c) => n + c.qty_claimed, 0);
        return {
          name: i.name,
          needed: i.qty_needed,
          claimed,
          still_needed: Math.max(0, i.qty_needed - claimed),
          ...(i.host_note ? { host_note: i.host_note } : {}),
          sign_ups: i.claims.map((c) => ({
            guest: c.guest_name,
            qty: c.qty_claimed,
            ...(c.dish_name ? { dish: c.dish_name } : {}),
            ...(c.serve_temp ? { served: c.serve_temp } : {}),
            ...(c.serves ? { serves: c.serves } : {}),
            ...(c.guest_note ? { note: c.guest_note } : {}),
          })),
        };
      });
      const { event_id, ...shown } = eventFields(event);
      return {
        event: shown,
        asks_hot_or_cold: !!event.ask_temp,
        items: summary,
        guest_link: links(ctx).guest(slug),
      };
    },
  },
  {
    name: "sign_up",
    title: "Sign up to bring something",
    description:
      "Use when the person, as a guest, wants to bring an item on a potluck list. Needs the guest link and the item's name as it appears on the list " +
      "(call get_guest_list first if unsure). Returns a sign_up_id; keep it, because cancel_sign_up needs it. " +
      "note_to_host is private to the host; note is visible to every guest.",
    inputSchema: {
      type: "object",
      properties: {
        guest_link: { type: "string", description: "The guest link the host shared, like https://bringest.com/e/…" },
        item: { type: "string", description: "The item's name, as it appears on the list." },
        guest_name: { type: "string", description: "The person's name, as the host and other guests should see it." },
        qty: { type: "integer", minimum: 1, maximum: 99, description: "How many of the item they'll bring. Default 1." },
        dish: { type: "string", description: "What exactly they'll bring, e.g. \"Strawberry ponche\"." },
        serves: { type: "integer", minimum: 1, maximum: 999, description: "How many people it feeds." },
        served: { type: "string", enum: ["hot", "cold"], description: "Only if get_guest_list says asks_hot_or_cold." },
        note: { type: "string", description: "A note every guest can see." },
        note_to_host: { type: "string", description: "A note only the host can see." },
      },
      required: ["guest_link", "item", "guest_name"],
    },
    async handler(args, ctx) {
      const slug = needGuestLink(args);
      const bucket = await guestBucket(slug);
      const { event, items } = await api_(ctx, "GET", `public/${slug}`);
      if (event.archived) throw new ToolError("closed", "The host has closed this event to new sign-ups.");
      const item = findItem(items, args.item);
      const before = new Set(item.claims.map((c) => c.id));
      const after = await api_(ctx, "POST", `items/${item.id}/claims`, {
        bucket,
        body: {
          guest_name: args.guest_name,
          qty_claimed: args.qty,
          dish_name: args.dish,
          serves: args.serves,
          serve_temp: event.ask_temp ? args.served : undefined,
          guest_note: args.note,
          note_to_host: args.note_to_host,
        },
      });
      const now = after.items.find((i) => i.id === item.id);
      const mine = now && now.claims.filter((c) => !before.has(c.id) && c.guest_name === String(args.guest_name).trim().slice(0, 80)).pop();
      const claimed = now ? now.claims.reduce((n, c) => n + c.qty_claimed, 0) : null;
      return {
        signed_up: { item: item.name, guest: args.guest_name, qty: args.qty || 1, ...(args.dish ? { dish: args.dish } : {}) },
        ...(mine ? { sign_up_id: mine.id } : {}),
        item_status: now ? { needed: now.qty_needed, claimed, still_needed: Math.max(0, now.qty_needed - claimed) } : undefined,
        event: { title: event.title, ...(event.when_text ? { when: event.when_text } : {}), ...(event.location ? { location: event.location } : {}) },
        guest_link: links(ctx).guest(slug),
        keep_sign_up_id: "Keep sign_up_id in this conversation; cancel_sign_up needs it. Without it, the person can change the sign-up on the guest page.",
      };
    },
  },
  {
    name: "cancel_sign_up",
    title: "Cancel a sign-up",
    description:
      "Use when the person wants to undo a sign-up that sign_up made for them. Needs the guest link and the sign_up_id that sign_up returned. " +
      "It can't cancel anyone else's sign-up; without the id, send the person to the guest page.",
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        guest_link: { type: "string", description: "The guest link the host shared, like https://bringest.com/e/…" },
        sign_up_id: { type: "string", description: "The sign_up_id that sign_up returned." },
      },
      required: ["guest_link", "sign_up_id"],
    },
    async handler(args, ctx) {
      const slug = needGuestLink(args);
      const id = String(args.sign_up_id);
      if (!/^[a-z0-9]{8,32}$/i.test(id)) throw new ToolError("bad_arguments", "That sign_up_id isn't valid.");
      const { items } = await api_(ctx, "GET", `public/${slug}`);
      const item = items.find((i) => i.claims.some((c) => c.id === id));
      if (!item) throw new ToolError("not_found", "That sign-up isn't on this event's list; it may already be cancelled.");
      const claim = item.claims.find((c) => c.id === id);
      const after = await api_(ctx, "DELETE", `claims/${id}`, { bucket: await guestBucket(slug) });
      const now = after.items.find((i) => i.id === item.id);
      const claimed = now ? now.claims.reduce((n, c) => n + c.qty_claimed, 0) : 0;
      return {
        cancelled: { item: item.name, guest: claim.guest_name, qty: claim.qty_claimed },
        item_status: now ? { needed: now.qty_needed, claimed, still_needed: Math.max(0, now.qty_needed - claimed) } : undefined,
        guest_link: links(ctx).guest(slug),
      };
    },
  },
];

/* ---- analytics adapter -------------------------------------------------- */

// Bringest's adapter: a daily count per tool and outcome, read by Gossip for
// Bringest. Another JBond app can send the same event anywhere, or nowhere.
async function track(event, ctx) {
  const db = ctx.env && ctx.env.DB;
  if (!db) return;
  await db
    .prepare(
      `INSERT INTO agent_calls (day, tool, ok, n, ms) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(day, tool, ok) DO UPDATE SET n = n + 1, ms = ms + excluded.ms`
    )
    .bind(event.at.slice(0, 10), event.tool, event.ok ? 1 : 0, event.ms)
    .run();
}

export const server = {
  name: "bringest",
  version: "1.0.0",
  instructions:
    "Bringest is a potluck sign-up list: a host lists what's needed, shares one guest link, and guests claim items. " +
    "There are no accounts. The host link is the only key to an event, so treat it like a password: " +
    "don't post it anywhere, and remind the person to save it when create_event returns a new one. " +
    "Share only guest_link with guests. A guest with only a guest link uses get_guest_list, sign_up and cancel_sign_up.",
  tools,
  track,
};

export async function onRequest(context) {
  const ctx = {
    request: context.request,
    env: context.env,
    waitUntil: context.waitUntil ? context.waitUntil.bind(context) : undefined,
  };
  return handleMcp(context.request, server, ctx);
}
