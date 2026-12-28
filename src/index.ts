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
      const org = url.searchParams.get("org") ?? "";
      if (!ORG_ID.test(org)) return Response.json({ error: "missing or invalid org id" }, { status: 400 });
      const agent = await getAgentByName(env.PolicyAgent, org);
      return agent.fetch(request);
    }
    if (url.pathname === "/" || url.pathname === "/index.html")
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
