// A small stateless MCP server (Streamable HTTP, JSON responses).
import { TOOLS, UserError } from "./whoop.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const INSTRUCTIONS =
  "Read-only access to the user's own WHOOP data. Start with get_daily_summary for trends or " +
  "'how am I doing' questions. Dated tools take `days` (counting back from today) or " +
  "start_date/end_date as YYYY-MM-DD. A WHOOP cycle runs from one sleep to the next, not midnight " +
  "to midnight. A null value means WHOOP has no score yet.";
const DATES = {
  days: { type: "integer", minimum: 1, maximum: 180, default: 7, description: "Days to include, counting back from today." },
  start_date: { type: "string", description: "First day, YYYY-MM-DD. Overrides days." },
  end_date: { type: "string", description: "Last day, YYYY-MM-DD. Defaults to today." },
};

const toolList = Object.entries(TOOLS).map(([name, t]) => ({
  name, title: t.title, description: t.description,
  inputSchema: { type: "object", properties: t.dated ? DATES : {}, additionalProperties: false },
  annotations: { title: t.title, readOnlyHint: true, openWorldHint: false },
}));

async function callTool(env, { name, arguments: args } = {}) {
  if (!Object.hasOwn(TOOLS, name ?? "")) return { error: { code: -32602, message: "Unknown tool" } };
  const given = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v != null));
  try {
    return { result: { content: [{ type: "text", text: JSON.stringify(await TOOLS[name].run(env, given)) }] } };
  } catch (e) {
    if (!(e instanceof UserError)) console.error("tool failed", name, e?.message);
    const text = e instanceof UserError ? e.message : "Something went wrong while reading WHOOP. Try again.";
    return { result: { isError: true, content: [{ type: "text", text }] } };
  }
}

async function dispatch(env, { method, params }) {
  switch (method) {
    case "initialize":
      return { result: {
        protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} }, serverInfo: { name: "whoop", title: "WHOOP", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      } };
    case "ping": return { result: {} };
    case "tools/list": return { result: { tools: toolList } };
    case "tools/call": return callTool(env, params);
    default: return { error: { code: -32601, message: "Method not found" } };
  }
}

export const mcpHandler = {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    let message;
    try { message = await request.json(); } catch { /* handled below */ }
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }, { status: 400 });
    }
    if (message.id === undefined || !message.method) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: message.id, ...(await dispatch(env, message)) });
  },
};
