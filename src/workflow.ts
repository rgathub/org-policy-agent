import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import type { PolicyAgent } from "./agent.ts";
import type { Finding } from "./policy.ts";

type Params = { policyId: string; accountIds: string[]; mode: "audit" | "enforce" };
type Progress = { finding: Finding; remediated: boolean };

/**
 * Rolls a newly approved policy out across every account under its OU.
 * Each account is its own durable step, so a failure or eviction mid-rollout
 * resumes from the next unchecked account instead of starting over.
 */
export class RolloutWorkflow extends AgentWorkflow<PolicyAgent, Params, Progress> {
  async run(event: AgentWorkflowEvent<Params>, step: AgentWorkflowStep) {
    const { policyId, accountIds, mode } = event.payload;
    const findings: Finding[] = [];
    const remediated: string[] = [];

    for (const accountId of accountIds) {
      const finding = await step.do(`check ${accountId}`, async () => {
        const f = await this.agent.checkAccount(policyId, accountId);
        return f as Finding;
      });

      let fixed = false;
      if (mode === "enforce" && !finding.compliant && !finding.skipped) {
        fixed = await step.do(`remediate ${accountId}`, { retries: { limit: 3, delay: "1 second", backoff: "exponential" } }, async () =>
          Boolean(await this.agent.remediateAccount(policyId, accountId)),
        );
        if (fixed) remediated.push(accountId);
      }

      findings.push(finding);
      await this.reportProgress({ finding, remediated: fixed });
      // Pace the demo so the UI can show the rollout moving account by account.
      await step.sleep(`pace ${accountId}`, "1 second");
    }

    await step.reportComplete({ findings, remediated });
    return { findings, remediated };
  }
}
