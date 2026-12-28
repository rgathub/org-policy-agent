# Prompt history

This project was built with Claude (Anthropic) as an AI coding agent, in two working sessions on December 28, 2026: one to build it, and one in Claude Code to deploy and test it. Cloudflare's assignment asks for the prompt history, so it's below: Rahul's prompts word for word, with what the agent did in response.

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

3. In Claude Code, with a handover file (`HANDOVER.md`, not committed) that the first session wrote to describe the project and the remaining steps:

   > Read HANDOVER.md and complete the remaining tasks in order: install and test, push to github.com/rgathub/org-policy-agent, deploy with wrangler, verify the live app with real Workers AI, update README.md and PROMPTS.md, then commit and push. Ask me before anything destructive.

   The agent asked one question along the way: GitHub had blocked the push because the commits carried a private email address, so should it rewrite the two unpushed commits or would Rahul change the GitHub setting? Rahul chose the option "Use noreply email (Recommended)". Rahul also approved the Wrangler login in the browser.

4. > delete the backup branch and the zip

   Housekeeping: a local copy of the original commits, and the zip the project arrived in.

5. > do a code review with sonnet as a subagent

   A second model (Claude Sonnet) reviewed the whole app without being told what the first agent thought of it. The agent then reproduced the main findings before reporting them, and offered to fix all seven, redeploy and push.

6. > Fix all seven

7. > create architecture.md

## Build log (agent steps)

### Session 1: build

- Read the Agents SDK skill and Workflows docs, then checked the installed `agents@0.38.1` type definitions for the `AgentWorkflow`, `runWorkflow` and `onWorkflow*` signatures instead of relying on memory.
- Wrote `src/policy.ts` first, as a pure, testable engine, then `llm.ts`, `agent.ts`, `workflow.ts` and the Worker entry.
- Ran `tsc`, then `wrangler dev` with `LLM_MODE=mock`, and exercised the flow over HTTP: chat → proposal (4 accounts affected, 2 failing) → approve in enforce mode → Workflow checked 4 accounts and remediated 2 → audit log recorded all three events. Invalid org ids are rejected with 400.
- Changed the UI from a static-assets binding to an HTML module bundled into the Worker, which simplifies deployment.
- Added Node test-runner tests (5 passing).

### Session 2: deploy and test with real Workers AI

- Ran the install, tests and typecheck, rewrote the author email on the two unpushed commits, pushed, and deployed with Wrangler.
- Sent six prompts, three times each, to the live app. All 12 guardrail requests produced the right OU and rule, and unsupported requests were declined. Enforce and report-only rollouts ran to completion.
- The same test exposed a bug the mock had hidden: chat replies were stubs such as "Certainly", and "Which accounts are out of compliance right now?" was answered "All", which was wrong. The prompt listed account names but no settings or compliance results.
- Fixed the prompt in `src/llm.ts` to include each account's settings and computed compliance, with clearer instructions for the reply.
- A re-test on the live app still gave 2 bad replies out of 21 (one "Certainly", one empty), so the agent added a check in code: the server writes the summary when a valid proposal comes with a stub reply, and otherwise retries once before asking the admin to rephrase.
- After redeploying, all 42 replies in the final live run were complete and correct. Added two tests (7 passing).
- Checked whether a rollout could start before its policy was saved, which would skip the first account. It didn't happen in 6 local and 18 live rollouts.

### Code review and fixes

The review found these problems, all now fixed:

1. A chat reply wrote back the state from before the model call, erasing any approval or rollout made while it was thinking. The agent now re-reads state after the call.
2. The Agents SDK accepts state updates over WebSocket by default, so a client that knew an org id could rewrite its policies and audit log. The Worker now refuses WebSockets, and the agent marks connections read-only.
3. Approving started the Workflow before saving the policy, and left the proposal pending meanwhile. Everything is now saved first, and undone if the Workflow fails to start.
4. Detaching a policy mid-rollout reported the unchecked accounts as compliant. Detach and reset now stop the Workflow, and skipped accounts are no longer counted as checked.
5. There were no usage limits. Added per-IP rate limits and caps on proposals and policies.
6. The stub-reply check from session 2 rejected correct short answers. It now only rejects empty or one-word answers.
7. In the UI, one failed refresh stopped rollout progress, and example prompts could be sent while a reply was pending.

Added nine tests that run the real `PolicyAgent` with overlapping requests (16 tests in total). Eight of them fail on the old code. The ninth covers a rollout that fails to start, which the old code already handled.

The first live check after deploying still showed bugs 1 and 3. The rollout ids showed that some Durable Objects were still running the old version, and every run on the new version was correct.

## Ideas for next iterations

- Replace the HTTP polling with the Agents SDK WebSocket state sync (`useAgent`), so rollouts push live.
- Model Cloudflare's real Organizations primitives, such as accounts, member roles and API token policies, and evaluate them against the Cloudflare API in read-only mode.
- Add a Cedar policy language backend for fine-grained rules, with `validateRule` becoming a schema check.
- Use `waitForApproval()` in the Workflow for a second approver on enforce-mode rollouts that touch many accounts.
