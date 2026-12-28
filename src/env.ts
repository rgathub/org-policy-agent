import type { PolicyAgent } from "./agent.ts";

export interface Env {
  PolicyAgent: DurableObjectNamespace<PolicyAgent>;
  ROLLOUT_WORKFLOW: Workflow;
  AI: Ai;
  /** Set to "mock" in .dev.vars to run locally without Workers AI. */
  LLM_MODE?: string;
}
