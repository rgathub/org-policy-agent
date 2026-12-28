import { getAgentByName } from "agents";
import type { Env } from "./env.ts";
import page from "../public/index.html";

export { PolicyAgent } from "./agent.ts";
export { RolloutWorkflow } from "./workflow.ts";

// Each browser gets its own org (its own Durable Object), so demo visitors never share state.
const ORG_ID = /^[a-z0-9-]{6,40}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      // The UI only uses HTTP, so don't expose the Agents SDK's WebSocket protocol.
      if (request.headers.has("upgrade")) return Response.json({ error: "WebSockets are not supported" }, { status: 400 });
      const org = url.searchParams.get("org") ?? "";
      if (!ORG_ID.test(org)) return Response.json({ error: "missing or invalid org id" }, { status: 400 });
      // Every org is a new Durable Object and chats cost model calls, so limit both per visitor.
      const limiter = request.method === "GET" ? env.READ_LIMITER : env.WRITE_LIMITER;
      const { success } = await limiter.limit({ key: request.headers.get("cf-connecting-ip") ?? "local" });
      if (!success)
        return Response.json({ error: "Too many requests. Wait a minute and try again." }, { status: 429, headers: { "retry-after": "60" } });
      const agent = await getAgentByName(env.PolicyAgent, org);
      return agent.fetch(request);
    }
    if (url.pathname === "/" || url.pathname === "/index.html")
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
