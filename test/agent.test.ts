// Runs the real PolicyAgent against a stub of the Agents SDK base class, to test what
// happens when requests overlap. Model calls and Workflow starts are held open by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const STUB = `export class Agent {
  constructor(env) { this.env = env; this.started = []; this.terminated = []; }
  get state() { return this._state ?? this.initialState; }
  setState(s) { this._state = s; }
  async runWorkflow(name, params, options) { this.started.push(options.id); await this.onStart?.(params); return options.id; }
  async terminateWorkflow(id) { this.terminated.push(id); }
}`;
registerHooks({
  resolve: (spec, ctx, next) =>
    spec === "agents" ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true } : next(spec, ctx),
});
const { PolicyAgent, MAX_PROPOSALS, MAX_POLICIES } = await import("../src/agent.ts");

const MFA_PARTNERS = { reply: "This requires MFA for Partners.", proposal: { name: "MFA", targetOu: "partners", rule: { type: "require_mfa" } } };
const ANSWER = { reply: "No accounts are out of compliance.", proposal: null };

function setup() {
  let respond: () => Promise<unknown> = async () => MFA_PARTNERS;
  const agent: any = new (PolicyAgent as any)({ AI: { run: async () => ({ response: await respond() }) } });
  const call = async (path: string, body: unknown = {}) => {
    const res = await agent.onRequest(new Request(`http://x/api${path}`, { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, data: await res.json() };
  };
  const propose = async () => {
    respond = async () => MFA_PARTNERS;
    return (await call("/chat", { message: "Require MFA for Partners" })).data.proposal.id as string;
  };
  /** Starts a chat whose model call only finishes when release() is called. */
  const slowChat = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    respond = () => gate.then(() => ANSWER);
    return { reply: call("/chat", { message: "who is out of compliance?" }), release };
  };
  return { agent, call, propose, slowChat };
}

test("a chat reply keeps approvals made while the model was thinking", async () => {
  const { agent, call, propose, slowChat } = setup();
  const proposalId = await propose();
  const chat = slowChat();
  await call("/approve", { proposalId, mode: "enforce" });
  chat.release();
  assert.equal((await chat.reply).status, 200);
  assert.equal(agent.state.policies.length, 1);
  assert.equal(agent.state.rollouts.length, 1);
  assert.equal(agent.state.proposals.length, 0);
  assert.equal(agent.state.chat.length, 4);
});

test("a chat reply does not bring back an org that was reset", async () => {
  const { agent, call, propose, slowChat } = setup();
  await propose();
  const chat = slowChat();
  await call("/reset");
  chat.release();
  assert.equal((await chat.reply).status, 400);
  assert.deepEqual([agent.state.chat.length, agent.state.proposals.length], [0, 0]);
});

test("the policy is saved before its workflow starts", async () => {
  const { agent, call, propose } = setup();
  let finding: any;
  agent.onStart = async (p: any) => (finding = await agent.checkAccount(p.policyId, p.accountIds[0]));
  await call("/approve", { proposalId: await propose(), mode: "enforce" });
  assert.equal(finding.compliant, false);
  assert.equal(finding.skipped, undefined);
});

test("a proposal can only be approved once, and not rejected after approval", async () => {
  const { agent, call, propose } = setup();
  const proposalId = await propose();
  const [a, b, c] = await Promise.all([
    call("/approve", { proposalId, mode: "audit" }),
    call("/approve", { proposalId, mode: "audit" }),
    call("/reject", { proposalId }),
  ]);
  assert.deepEqual([a.status, b.status, c.status], [200, 400, 400]);
  assert.equal(agent.state.policies.length, 1);
  assert.equal(agent.started.length, 1);
});

test("a rollout that fails to start puts the proposal back", async () => {
  const { agent, call, propose } = setup();
  const proposalId = await propose();
  agent.onStart = async () => { throw new Error("no capacity"); };
  assert.equal((await call("/approve", { proposalId, mode: "enforce" })).status, 400);
  assert.deepEqual([agent.state.policies.length, agent.state.rollouts.length], [0, 0]);
  assert.equal(agent.state.proposals[0].id, proposalId);
});

test("detach stops the rollout, and late results are not reported as compliant", async () => {
  const { agent, call, propose } = setup();
  const { policy, rollout } = (await call("/approve", { proposalId: await propose(), mode: "enforce" })).data;
  await call("/detach", { policyId: policy.id });
  assert.deepEqual(agent.terminated, [rollout.id]);
  const finding = await agent.checkAccount(policy.id, "acc-reseller");
  assert.deepEqual([finding.compliant, finding.skipped], [false, true]);
  const audit = agent.state.audit.length;
  await agent.onWorkflowComplete("ROLLOUT_WORKFLOW", rollout.id, { findings: [finding], remediated: [] });
  assert.equal(agent.state.rollouts[0].status, "stopped");
  assert.equal(agent.state.audit.length, audit);
});

test("a reset stops rollouts, including one that is still starting", async () => {
  const { agent, call, propose } = setup();
  const { rollout } = (await call("/approve", { proposalId: await propose(), mode: "enforce" })).data;
  const proposalId = await propose();
  agent.onStart = () => call("/reset");
  await call("/approve", { proposalId, mode: "enforce" });
  assert.ok(agent.terminated.includes(rollout.id));
  assert.ok(agent.terminated.includes(agent.started[1]));
  await agent.onWorkflowComplete("ROLLOUT_WORKFLOW", rollout.id, { findings: [], remediated: [] });
  assert.deepEqual([agent.state.policies.length, agent.state.rollouts.length, agent.state.audit.length], [0, 0, 0]);
});

test("proposals and policies are capped", async () => {
  const { agent, call, propose } = setup();
  for (let i = 0; i < MAX_PROPOSALS; i++) await propose();
  assert.equal((await call("/chat", { message: "one more" })).data.proposal, null);
  assert.equal(agent.state.proposals.length, MAX_PROPOSALS);
  agent.setState({ ...agent.state, policies: Array(MAX_POLICIES).fill({ id: "p" }) });
  assert.equal((await call("/approve", { proposalId: agent.state.proposals[0].id })).status, 400);
});

test("websocket clients cannot write state", () => {
  assert.equal(setup().agent.shouldConnectionBeReadonly(), true);
});
