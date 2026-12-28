# Org Policy Assistant

An AI assistant for managing guardrails across an account hierarchy, modeled on Cloudflare Organizations and its upcoming Policies. You describe a guardrail in plain English. The assistant turns it into a structured policy, and you approve or reject it. A durable Workflow then rolls it out account by account, reporting drift and optionally fixing it.

**Live demo:** https://org-policy-agent.org-policy-agent.workers.dev

Built for the optional assignment in Cloudflare's Principal Software Engineer (Organizations and Partners) application.

## What it does

- **Chat to propose.** Prompts like "Block public R2 buckets for everything under Engineering" or "Finance data must stay in the US" become a proposal: a rule, the organizational unit (OU) it attaches to, how many accounts it covers, and how many would fail it today.
- **Human approval.** The model never changes anything by itself. Every proposal waits for an admin to **approve and remediate**, **approve as report-only**, or **reject**.
- **Inheritance.** A policy attached to an OU applies to every account beneath it. Each account shows its effective (inherited) policies and their compliance status.
- **Durable rollout.** A Workflow checks each account in its own step, remediates it in enforce mode, and streams progress back to the agent. If it's interrupted, it resumes from the next account.
- **Memory and audit.** Each org keeps its tree, policies, proposals, rollouts, an audit log and its chat history in its own Durable Object, so returning to the page restores the conversation.

## Architecture

```
Browser (chat + org view)
   │  fetch /api/*?org=<id>
   ▼
Worker (src/index.ts) ──getAgentByName──▶ PolicyAgent  (Agents SDK Agent = Durable Object, one per org)
                                          │  state: org tree, policies, proposals, rollouts, audit, chat
                                          │
                                          ├─▶ Workers AI  @cf/meta/llama-3.3-70b-instruct-fp8-fast
                                          │     (JSON-schema output → validated by src/policy.ts)
                                          │
                                          └─runWorkflow─▶ RolloutWorkflow (AgentWorkflow)
                                                ├ step.do("check <account>")      → agent.checkAccount()
                                                ├ step.do("remediate <account>")  → agent.remediateAccount()  [enforce mode, retries]
                                                ├ reportProgress()                → agent.onWorkflowProgress()
                                                └ step.reportComplete()           → agent.onWorkflowComplete()
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the request flow, state, concurrency and failure handling.

| Assignment component | Implementation |
| --- | --- |
| LLM | Llama 3.3 70B on Workers AI, with JSON-schema structured output |
| Workflow / coordination | `PolicyAgent` (Durable Object via the Agents SDK) plus `RolloutWorkflow` (Cloudflare Workflows) |
| User input via chat | Chat UI served by the Worker (`public/index.html`) |
| Memory or state | Agent state in Durable Object SQLite: org, policies, rollouts, audit log, chat history |

## Design choices

- **The model proposes; deterministic code decides.** `validateRule` rejects unknown rule types, regions and out-of-range values, and the agent checks the target OU exists. A hallucinated OU or rule shows up as an explanation in chat, never as a policy.
- **Compliance is computed, not guessed.** The prompt includes each account's settings and its evaluated policy results, so the model reports compliance instead of inferring it. If a reply comes back empty or as a one-word stub, the server writes the proposal summary itself, or retries once.
- **One Durable Object per org.** Each browser gets its own org id, which mirrors tenant isolation: no shared state between visitors. Requests to one org can still overlap while the agent waits on the model or on a Workflow starting, so handlers save their decision before waiting and re-read state afterwards.
- **One durable step per account.** Rollouts are idempotent per account and resume after failure. Remediation retries with exponential backoff.
- **Limits for a public demo.** Each visitor IP gets 20 writes and 200 reads a minute through Workers rate limiting, which counts per Cloudflare location and with a short delay. It stops sustained use, but a quick burst can get through. An org can hold 10 pending proposals and 20 active policies. WebSocket connections are refused, because the UI only uses HTTP and the Agents SDK would otherwise let a client write state directly.
- **A small, typed rule set.** Four rule types: deny public buckets, require MFA, allowed regions, and maximum API token lifetime. Each has an evaluator and a remediator, and tests check that remediation always produces compliance.

## Run it

```bash
npm install
echo 'LLM_MODE=mock' > .dev.vars   # optional: run without Workers AI using a deterministic stand-in
npm run dev                         # http://localhost:8787
npm test                            # policy engine, model output and overlapping requests (Node 22.15+)
npm run typecheck
npm run deploy                      # wrangler deploy
```

## Layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Worker entry: routes `/api/*` to the org's agent and serves the UI |
| `src/agent.ts` | `PolicyAgent`: chat, proposals, approval, Workflow callbacks, audit |
| `src/workflow.ts` | `RolloutWorkflow`: per-account check and remediate steps |
| `src/llm.ts` | Prompt, JSON schema, Workers AI call, defensive parsing, local mock |
| `src/policy.ts` | Org model, inheritance, rule validation, evaluation, remediation, seed data |
| `public/index.html` | Single-file UI |
| `test/policy.test.ts` | Policy engine, prompt and model-output tests |
| `test/agent.test.ts` | Tests of `PolicyAgent` with overlapping requests, on a stubbed SDK base class |
| `ARCHITECTURE.md` | How the pieces fit together, and why |
| `PROMPTS.md` | Prompt history for the AI-assisted build |

## AI assistance

Built with Claude (Anthropic) as an AI coding agent. The prompts and decisions are in [PROMPTS.md](PROMPTS.md).
