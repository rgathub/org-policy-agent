import { Agent } from "agents";
import { askModel, isStub, type ChatTurn } from "./llm.ts";
import {
  accountsUnder,
  describeRule,
  effectivePolicies,
  evaluate,
  remediate,
  seedOrg,
  validateRule,
  type Account,
  type Finding,
  type OrgUnit,
  type Policy,
  type PolicyRule,
} from "./policy.ts";
import type { Env } from "./env.ts";

export type Proposal = {
  id: string;
  name: string;
  targetOu: string;
  rule: PolicyRule;
  affected: number; // accounts the policy would apply to
  wouldFail: number; // of those, how many are out of compliance today
  createdAt: string;
};

export type Rollout = {
  id: string;
  policyId: string;
  mode: "audit" | "enforce";
  status: "running" | "complete" | "error" | "stopped";
  checked: number;
  total: number;
  findings: Finding[];
  remediated: string[];
  error?: string;
};

export type AuditEntry = { at: string; actor: "admin" | "assistant" | "workflow"; text: string };

export type State = {
  units: OrgUnit[];
  accounts: Account[];
  policies: Policy[];
  proposals: Proposal[];
  rollouts: Rollout[];
  audit: AuditEntry[];
  chat: ChatTurn[];
};

// Keep one org's state row, and the prompt built from it, to a bounded size.
export const MAX_PROPOSALS = 10;
export const MAX_POLICIES = 20;

const now = () => new Date().toISOString();
const id = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/**
 * One PolicyAgent (a Durable Object) per org: it holds the org tree, policies,
 * pending proposals, rollout results, audit log and chat memory in its own storage.
 *
 * Other requests can run whenever a handler awaits something slow, such as the model or
 * starting a Workflow. So handlers save what they decided before an await, and re-read
 * this.state after it instead of writing back an old copy.
 */
export class PolicyAgent extends Agent<Env, State> {
  initialState: State = { ...seedOrg(), policies: [], proposals: [], rollouts: [], audit: [], chat: [] };

  /** Goes up on every reset, so work that was in flight can tell its org is gone. */
  private resets = 0;

  // The UI only uses HTTP. Without this, the SDK lets any WebSocket client replace the whole state.
  shouldConnectionBeReadonly(): boolean {
    return true;
  }

  private log(actor: AuditEntry["actor"], text: string, s: State = this.state): AuditEntry[] {
    return [{ at: now(), actor, text }, ...s.audit].slice(0, 100);
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/api/, "");
    try {
      if (request.method === "GET" && route === "/state") return json(this.view());
      if (request.method !== "POST") return json({ error: "not found" }, 404);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      switch (route) {
        case "/chat":
          return json(await this.chat(String(body.message ?? "").slice(0, 1000)));
        case "/approve":
          return json(await this.approve(String(body.proposalId), body.mode === "enforce" ? "enforce" : "audit"));
        case "/reject":
          return json(this.reject(String(body.proposalId)));
        case "/detach":
          return json(await this.detach(String(body.policyId)));
        case "/reset":
          return json(await this.reset());
      }
      return json({ error: "not found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  /** State plus each account's effective (inherited) policies and compliance. */
  view() {
    const s = this.state;
    const accounts = s.accounts.map((a) => {
      const eff = effectivePolicies(s.units, s.policies, a);
      const checks = eff.map((p) => ({ policyId: p.id, policy: p.name, ...evaluate(p.rule, a.config) }));
      return { ...a, effective: checks, compliant: checks.every((c) => c.compliant) };
    });
    return { ...s, accounts };
  }

  private async chat(message: string) {
    if (!message.trim()) throw new Error("empty message");
    const before = this.state;
    const resets = this.resets;
    const out = await askModel(this.env, before.units, before.accounts, before.policies, before.chat, message);
    if (resets !== this.resets) throw new Error("the demo was reset before the assistant replied");
    const s = this.state; // re-read: approvals and rollouts may have moved on while the model was thinking
    let reply = out.reply;
    let proposal: Proposal | null = null;

    if (out.proposal) {
      // Never trust the model: check the OU and rule before showing a proposal.
      const ou = s.units.find((u) => u.id === out.proposal!.targetOu);
      const v = validateRule(out.proposal.rule);
      if (!ou) reply += ` (I couldn't match OU "${out.proposal.targetOu}", so nothing was proposed.)`;
      else if (!v.ok) reply += ` (Proposal rejected by validation: ${v.error}.)`;
      else if (s.proposals.length >= MAX_PROPOSALS)
        reply = `There are already ${MAX_PROPOSALS} proposals waiting. Approve or reject one, then ask again.`;
      else {
        const targets = accountsUnder(s.units, s.accounts, ou.id);
        proposal = {
          id: id("prop"),
          name: out.proposal.name.slice(0, 80),
          targetOu: ou.id,
          rule: v.rule,
          affected: targets.length,
          wouldFail: targets.filter((a) => !evaluate(v.rule, a.config).compliant).length,
          createdAt: now(),
        };
        if (isStub(reply, 4))
          reply = `I've proposed "${describeRule(v.rule)}" for ${ou.name}. It covers ${proposal.affected} accounts, ${proposal.wouldFail} of which would fail today, and needs your approval.`;
      }
    }

    const chat: ChatTurn[] = [
      ...s.chat,
      { role: "user" as const, content: message },
      { role: "assistant" as const, content: reply },
    ].slice(-40);
    this.setState({
      ...s,
      chat,
      proposals: proposal ? [proposal, ...s.proposals] : s.proposals,
      audit: proposal
        ? this.log("assistant", `Proposed "${proposal.name}" on ${proposal.targetOu}: ${describeRule(proposal.rule)}`)
        : s.audit,
    });
    return { reply, proposal };
  }

  private async approve(proposalId: string, mode: "audit" | "enforce") {
    const s = this.state;
    const p = s.proposals.find((x) => x.id === proposalId);
    if (!p) throw new Error("proposal not found");
    if (s.policies.length >= MAX_POLICIES) throw new Error(`only ${MAX_POLICIES} policies can be active; detach one first`);
    const policy: Policy = {
      id: id("pol"),
      name: p.name,
      targetOu: p.targetOu,
      rule: p.rule,
      createdAt: now(),
      approvedBy: "admin",
    };
    const targets = accountsUnder(s.units, s.accounts, p.targetOu).map((a) => a.id);
    const rollout: Rollout = {
      id: `wf_${crypto.randomUUID()}`,
      policyId: policy.id,
      mode,
      status: "running",
      checked: 0,
      total: targets.length,
      findings: [],
      remediated: [],
    };
    // Save everything first: the proposal can't be approved twice, and the Workflow's
    // first check always finds its policy.
    this.setState({
      ...s,
      policies: [...s.policies, policy],
      proposals: s.proposals.filter((x) => x.id !== proposalId),
      rollouts: [rollout, ...s.rollouts].slice(0, 20),
      audit: this.log("admin", `Approved "${policy.name}" (${mode}) and started rollout to ${targets.length} accounts`),
    });
    const resets = this.resets;
    try {
      await this.runWorkflow("ROLLOUT_WORKFLOW", { policyId: policy.id, accountIds: targets, mode }, { id: rollout.id });
    } catch (err) {
      await this.stopWorkflows([rollout.id]); // in case it was created before the failure
      const cur = this.state;
      // Put the proposal back, unless the policy was detached or the org reset meanwhile.
      if (resets === this.resets && cur.policies.some((x) => x.id === policy.id))
        this.setState({
          ...cur,
          policies: cur.policies.filter((x) => x.id !== policy.id),
          proposals: [p, ...cur.proposals],
          rollouts: cur.rollouts.filter((x) => x.id !== rollout.id),
          audit: this.log("workflow", `Could not start the rollout of "${policy.name}", so it was not applied`),
        });
      throw err;
    }
    // A detach or reset that arrived while the Workflow was starting could not stop it yet.
    if (resets !== this.resets || !this.state.policies.some((x) => x.id === policy.id)) await this.stopWorkflows([rollout.id]);
    return { policy, rollout };
  }

  /** Best effort: if one can't be stopped, its callbacks are ignored and its checks are skipped. */
  private async stopWorkflows(ids: string[]) {
    await Promise.all(
      ids.map((x) => this.terminateWorkflow(x).catch((err) => console.warn(`could not stop workflow ${x}:`, err))),
    );
  }

  private async reset() {
    const running = this.state.rollouts.filter((r) => r.status === "running").map((r) => r.id);
    this.resets++;
    this.setState(this.initialState);
    await this.stopWorkflows(running);
    return this.view();
  }

  private reject(proposalId: string) {
    const s = this.state;
    const p = s.proposals.find((x) => x.id === proposalId);
    if (!p) throw new Error("proposal not found");
    this.setState({
      ...s,
      proposals: s.proposals.filter((x) => x.id !== proposalId),
      audit: this.log("admin", `Rejected proposal "${p.name}"`),
    });
    return { ok: true };
  }

  private async detach(policyId: string) {
    const s = this.state;
    const p = s.policies.find((x) => x.id === policyId);
    if (!p) throw new Error("policy not found");
    const running = s.rollouts.filter((r) => r.policyId === policyId && r.status === "running").map((r) => r.id);
    this.setState({
      ...s,
      policies: s.policies.filter((x) => x.id !== policyId),
      rollouts: s.rollouts.map((r) => (running.includes(r.id) ? { ...r, status: "stopped" as const } : r)),
      audit: this.log("admin", `Detached policy "${p.name}" from ${p.targetOu}${running.length ? " and stopped its rollout" : ""}`),
    });
    await this.stopWorkflows(running);
    return { ok: true };
  }

  // ---- Called by the RolloutWorkflow over RPC, one durable step per account ----

  async checkAccount(policyId: string, accountId: string): Promise<Finding> {
    const s = this.state;
    const policy = s.policies.find((p) => p.id === policyId);
    const account = s.accounts.find((a) => a.id === accountId);
    if (!policy || !account)
      return { accountId, policyId, compliant: false, skipped: true, detail: "not checked (policy or account removed)" };
    return { accountId, policyId, ...evaluate(policy.rule, account.config) };
  }

  async remediateAccount(policyId: string, accountId: string): Promise<boolean> {
    const s = this.state;
    const policy = s.policies.find((p) => p.id === policyId);
    if (!policy) return false;
    this.setState({
      ...s,
      accounts: s.accounts.map((a) => (a.id === accountId ? { ...a, config: remediate(policy.rule, a.config) } : a)),
    });
    return true;
  }

  async onWorkflowProgress(_name: string, workflowId: string, progress: unknown) {
    const p = progress as { finding: Finding; remediated: boolean };
    const s = this.state;
    this.setState({
      ...s,
      rollouts: s.rollouts.map((r) =>
        r.id === workflowId && r.status === "running" && !r.findings.some((f) => f.accountId === p.finding.accountId)
          ? {
              ...r,
              checked: r.checked + 1,
              findings: [...r.findings, p.finding],
              remediated: p.remediated ? [...r.remediated, p.finding.accountId] : r.remediated,
            }
          : r,
      ),
    });
  }

  async onWorkflowComplete(_name: string, workflowId: string, result?: unknown) {
    const r = result as { findings: Finding[]; remediated: string[] };
    const s = this.state;
    const ro = s.rollouts.find((x) => x.id === workflowId);
    if (ro?.status !== "running") return; // stopped by a detach or reset
    const policy = s.policies.find((p) => p.id === ro.policyId);
    const checked = r.findings.filter((f) => !f.skipped).length;
    const drift = r.findings.filter((f) => !f.compliant && !f.skipped).length;
    this.setState({
      ...s,
      rollouts: s.rollouts.map((x) =>
        x.id === workflowId
          ? { ...x, status: "complete", checked, findings: r.findings, remediated: r.remediated }
          : x,
      ),
      audit: this.log(
        "workflow",
        `Rollout of "${policy?.name ?? "policy"}" finished: ${checked} checked, ${drift} out of compliance, ${r.remediated.length} remediated`,
      ),
    });
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    const s = this.state;
    if (!s.rollouts.some((x) => x.id === workflowId && x.status === "running")) return;
    this.setState({
      ...s,
      rollouts: s.rollouts.map((x) => (x.id === workflowId ? { ...x, status: "error", error } : x)),
      audit: this.log("workflow", `Rollout failed: ${error}`),
    });
  }
}
