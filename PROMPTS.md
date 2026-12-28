# Prompt history

This project was built with Claude (Anthropic) as an AI coding agent, in a single working session on December 28, 2026. Cloudflare's assignment asks for the prompt history, so it's below: Rahul's prompts word for word, then the plan the agent worked from and the follow-up direction.

## Prompts

1. > check the optional assignment on that page

   The agent read the assignment on the job posting: an AI-powered app on Cloudflare with an LLM, workflow or coordination, chat or voice input, and memory or state. It also read the linked Agents SDK docs.

   It suggested building something close to the Organizations and Partners team's own roadmap: a chat assistant that turns plain-English guardrails into policies on an org hierarchy, requires human approval, and rolls approved policies out across child accounts with a Workflow.

2. > do it

   The agent built the project from this brief, which it had proposed and Rahul approved:

   - Agents SDK `Agent` (a Durable Object) per org, holding the org tree, policies, pending proposals, rollouts, audit log and chat memory.
   - Workers AI, Llama 3.3 70B, with JSON-schema output for structured proposals.
   - The model may only propose. Server-side validation checks the rule and target OU, and an admin approves in enforce or report-only mode, or rejects.
   - `AgentWorkflow` rollout with one durable step per account: check, optionally remediate with retries, report progress back to the agent.
   - Policy inheritance down the OU tree, and an effective-policy view per account.
   - A single-page chat UI with org tree, proposals, rollouts, policies and audit log.
   - Tests for inheritance, validation, evaluate/remediate consistency and output parsing.
   - A mock LLM mode for local development without Workers AI credentials.

## Build log (agent steps)

- Read the Agents SDK skill and Workflows docs, then checked the installed `agents@0.38.1` type definitions for the `AgentWorkflow`, `runWorkflow` and `onWorkflow*` signatures instead of relying on memory.
- Wrote `src/policy.ts` first, as a pure, testable engine, then `llm.ts`, `agent.ts`, `workflow.ts` and the Worker entry.
- Ran `tsc`, then `wrangler dev` with `LLM_MODE=mock`, and exercised the flow over HTTP: chat → proposal (4 accounts affected, 2 failing) → approve in enforce mode → Workflow checked 4 accounts and remediated 2 → audit log recorded all three events. Invalid org ids are rejected with 400.
- Changed the UI from a static-assets binding to an HTML module bundled into the Worker, which simplifies deployment.
- Added Node test-runner tests (5 passing).

## Ideas for next iterations

- Replace the HTTP polling with the Agents SDK WebSocket state sync (`useAgent`), so rollouts push live.
- Model Cloudflare's real Organizations primitives, such as accounts, member roles and API token policies, and evaluate them against the Cloudflare API in read-only mode.
- Add a Cedar policy language backend for fine-grained rules, with `validateRule` becoming a schema check.
- Use `waitForApproval()` in the Workflow for a second approver on enforce-mode rollouts that touch many accounts.
