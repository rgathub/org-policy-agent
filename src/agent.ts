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
  status: "running" | "complete" | "error";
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

const now = () => new Date().toISOString();
const id = (p: string) => `${p}_${crypto.randomUUID().slice(0, 8)}`;
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/**
 * One PolicyAgent (a Durable Object) per org: it holds the org tree, policies,
 * pending proposals, rollout results, audit log and chat memory in its own storage.
 */
export class PolicyAgent extends Agent<Env, State> {
  initialState: State = { ...seedOrg(), policies: [], proposals: [], rollouts: [], audit: [], chat: [] };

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
          return json(this.detach(String(body.policyId)));
        case "/reset":
          this.setState(this.initialState);
          return json(this.view());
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
    const s = this.state;
    const out = await askModel(this.env, s.units, s.accounts, s.policies, s.chat, message);
    let reply = out.reply;
    let proposal: Proposal | null = null;

    if (out.proposal) {
      // Never trust the model: check the OU and rule before showing a proposal.
      const ou = s.units.find((u) => u.id === out.proposal!.targetOu);
      const v = validateRule(out.proposal.rule);
      if (!ou) reply += ` (I couldn't match OU "${out.proposal.targetOu}", so nothing was proposed.)`;
      else if (!v.ok) reply += ` (Proposal rejected by validation: ${v.error}.)`;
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
        if (isStub(reply))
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
    const policy: Policy = {
      id: id("pol"),
      name: p.name,
      targetOu: p.targetOu,
      rule: p.rule,
      createdAt: now(),
      approvedBy: "admin",
    };
    const targets = accountsUnder(s.units, s.accounts, p.targetOu).map((a) => a.id);
    const rolloutId = await this.runWorkflow("ROLLOUT_WORKFLOW", {
      policyId: policy.id,
      accountIds: targets,
      mode,
    });
    const rollout: Rollout = {
      id: rolloutId,
      policyId: policy.id,
      mode,
      status: "running",
      checked: 0,
      total: targets.length,
      findings: [],
      remediated: [],
    };
    const cur = this.state;
    this.setState({
      ...cur,
      policies: [...cur.policies, policy],
      proposals: cur.proposals.filter((x) => x.id !== proposalId),
      rollouts: [rollout, ...cur.rollouts].slice(0, 20),
      audit: this.log("admin", `Approved "${policy.name}" (${mode}) and started rollout to ${targets.length} accounts`, cur),
    });
    return { policy, rollout };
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

  private detach(policyId: string) {
    const s = this.state;
    const p = s.policies.find((x) => x.id === policyId);
    if (!p) throw new Error("policy not found");
    this.setState({
      ...s,
      policies: s.policies.filter((x) => x.id !== policyId),
      audit: this.log("admin", `Detached policy "${p.name}" from ${p.targetOu}`),
    });
    return { ok: true };
  }

  // ---- Called by the RolloutWorkflow over RPC, one durable step per account ----

  async checkAccount(policyId: string, accountId: string): Promise<Finding> {
    const s = this.state;
    const policy = s.policies.find((p) => p.id === policyId);
    const account = s.accounts.find((a) => a.id === accountId);
    if (!policy || !account) return { accountId, policyId, compliant: true, detail: "skipped (policy or account removed)" };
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
        r.id === workflowId && !r.findings.some((f) => f.accountId === p.finding.accountId)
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
    const policy = s.policies.find((p) => p.id === ro?.policyId);
    const drift = r.findings.filter((f) => !f.compliant).length;
    this.setState({
      ...s,
      rollouts: s.rollouts.map((x) =>
        x.id === workflowId
          ? { ...x, status: "complete", checked: r.findings.length, findings: r.findings, remediated: r.remediated }
          : x,
      ),
      audit: this.log(
        "workflow",
        `Rollout of "${policy?.name ?? "policy"}" finished: ${r.findings.length} checked, ${drift} out of compliance, ${r.remediated.length} remediated`,
      ),
    });
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    const s = this.state;
    this.setState({
      ...s,
      rollouts: s.rollouts.map((x) => (x.id === workflowId ? { ...x, status: "error", error } : x)),
      audit: this.log("workflow", `Rollout failed: ${error}`),
    });
  }
}
