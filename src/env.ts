import type { PolicyAgent } from "./agent.ts";

export interface Env {
  PolicyAgent: DurableObjectNamespace<PolicyAgent>;
  ROLLOUT_WORKFLOW: Workflow;
  AI: Ai;
  /** Per-IP limits, configured in wrangler.jsonc. */
  WRITE_LIMITER: RateLimit;
  READ_LIMITER: RateLimit;
  /** Set to "mock" in .dev.vars to run locally without Workers AI. */
  LLM_MODE?: string;
}
