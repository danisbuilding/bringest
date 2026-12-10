// JBond: a small, app-agnostic MCP server core.
//
// Stateless Streamable HTTP: every request is one JSON-RPC message in a POST,
// every answer is plain JSON. No sessions, no SSE, no SDK, no dependencies.
// The core knows nothing about the app it serves: an app passes in its tools
// and two adapters (track, and whatever its handlers need through `ctx`).
//
// House rules: https://claude.ai/artifact/SPqD5eJraZ7twxzd1K1JDs

export const JBOND_VERSION = "1.0.0";

// Newest first. A client asking for one of these gets it back; anything else
// gets the newest, and the client decides whether it can work with that.
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

// Thrown by a tool handler for a failure the agent should relay to the person.
// `code` is a short machine word for analytics; `message` is one plain sentence.
export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

const reply = (payload, status = 200) =>
  new Response(payload === null ? null : JSON.stringify(payload), {
    status,
    headers: {
      ...(payload === null ? {} : { "content-type": "application/json; charset=utf-8" }),
      "cache-control": "no-store",
    },
  });

// Just enough JSON Schema to catch what agents actually get wrong: a missing
// required field, or a value of the wrong basic type. Anything finer is the
// handler's job, using the app's own validation.
function checkArgs(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "Arguments must be an object.";
  for (const name of schema.required || []) {
    if (args[name] === undefined || args[name] === null || args[name] === "") return `Missing required argument: ${name}.`;
  }
  for (const [name, spec] of Object.entries(schema.properties || {})) {
    const v = args[name];
    if (v === undefined || v === null || !spec.type) continue;
    const types = Array.isArray(spec.type) ? spec.type : [spec.type];
    const ok = types.some((t) =>
      t === "array" ? Array.isArray(v)
      : t === "integer" ? Number.isInteger(v)
      : t === "object" ? typeof v === "object" && !Array.isArray(v)
      : typeof v === t
    );
    if (!ok) return `Argument ${name} should be ${types.join(" or ")}.`;
    if (spec.enum && !spec.enum.includes(v)) return `Argument ${name} must be one of: ${spec.enum.join(", ")}.`;
  }
  return null;
}

// What tools/list shows. Handlers and anything private stay out.
function describe(tool) {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: !!tool.readOnly,
      destructiveHint: !!tool.destructive,
      idempotentHint: !!tool.readOnly,
      openWorldHint: false,
    },
  };
}

/**
 * Handle one HTTP request to an MCP endpoint.
 *
 * server = {
 *   name, version, instructions?,
 *   tools: [{ name, title?, description, inputSchema, readOnly?, destructive?, handler(args, ctx) }],
 *   track?: (event) => void | Promise<void>,   // analytics adapter, optional
 *   allowedOrigins?: string[],                 // browser origins allowed besides the endpoint's own
 * }
 * ctx is passed through to every handler untouched (request, env, waitUntil...).
 * A handler returns plain data; it becomes structuredContent and JSON text.
 */
export async function handleMcp(request, server, ctx = {}) {
  const url = new URL(request.url);

  // A browser page on another site must not be able to drive the server from
  // a visitor's browser. Server-to-server clients send no Origin at all.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin && !(server.allowedOrigins || []).includes(origin)) {
    return reply(rpcError(null, -32600, "Origin not allowed."), 403);
  }

  // No server-initiated stream: GET is not offered, which the spec allows.
  if (request.method !== "POST") {
    const res = reply(rpcError(null, -32600, "Use POST."), 405);
    res.headers.set("allow", "POST");
    return res;
  }

  let msg;
  try {
    msg = JSON.parse(await request.text());
  } catch {
    return reply(rpcError(null, -32700, "Body is not valid JSON."), 400);
  }
  if (Array.isArray(msg)) return reply(rpcError(null, -32600, "Batches are not supported."), 400);
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return reply(rpcError(msg && msg.id, -32600, "Not a JSON-RPC 2.0 request."), 400);
  }

  // Notifications (no id) and client responses need no answer.
  if (msg.id === undefined || msg.id === null) return reply(null, 202);

  const { id, method } = msg;
  const params = msg.params || {};

  if (method === "initialize") {
    const asked = params.protocolVersion;
    return reply(rpcResult(id, {
      protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: server.name, version: server.version || JBOND_VERSION },
      ...(server.instructions ? { instructions: server.instructions } : {}),
    }));
  }

  if (method === "ping") return reply(rpcResult(id, {}));

  if (method === "tools/list") return reply(rpcResult(id, { tools: server.tools.map(describe) }));

  if (method === "tools/call") {
    const tool = server.tools.find((t) => t.name === params.name);
    if (!tool) return reply(rpcError(id, -32602, `Unknown tool: ${params.name}.`));
    const args = params.arguments === undefined ? {} : params.arguments;
    const bad = checkArgs(tool.inputSchema || {}, args);

    const started = Date.now();
    let result;
    let errorCode = null;
    if (bad) {
      errorCode = "bad_arguments";
      result = { content: [{ type: "text", text: bad }], isError: true };
    } else {
      try {
        const data = await tool.handler(args, ctx);
        result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false };
      } catch (err) {
        const known = err instanceof ToolError;
        errorCode = known ? err.code : "internal";
        if (!known) console.error("jbond tool", tool.name, err);
        result = {
          content: [{ type: "text", text: known ? err.message : "Something went wrong on our side. Try again in a minute." }],
          isError: true,
        };
      }
    }

    if (server.track) {
      const event = {
        name: "jbond.tool_call",
        app: server.name,
        tool: tool.name,
        ok: !errorCode,
        ...(errorCode ? { error: errorCode } : {}),
        ms: Date.now() - started,
        at: new Date().toISOString(),
      };
      // Analytics must never fail or slow the call the agent is waiting on.
      const work = Promise.resolve().then(() => server.track(event, ctx)).catch(() => {});
      if (ctx.waitUntil) ctx.waitUntil(work); else await work;
    }
    return reply(rpcResult(id, result));
  }

  return reply(rpcError(id, -32601, `Unknown method: ${method}.`));
}
