# Architecture

Org Policy Assistant turns a plain-English request into a policy on an org hierarchy, waits for an admin to approve it, and rolls it out account by account. It runs as a single Cloudflare Worker with a Durable Object, a Workflow and Workers AI.

The rule behind the design is that **the model proposes and deterministic code decides**. Model output can become a pending proposal, but it can't change a policy or an account.

The accounts are simulated: "remediation" edits sample data held in the Durable Object, not real Cloudflare accounts.

## Components

```mermaid
flowchart LR
  UI["Browser<br/>public/index.html"] -->|"HTTP /api/*?org=id"| W["Worker<br/>src/index.ts"]
  W -->|getAgentByName| A["PolicyAgent<br/>Durable Object, one per org<br/>src/agent.ts"]
  A -->|"prompt, JSON schema"| AI["Workers AI<br/>Llama 3.3 70B<br/>src/llm.ts"]
  A -->|"validate, evaluate, remediate"| P["Policy engine<br/>src/policy.ts"]
  A -->|"start, stop"| R["RolloutWorkflow<br/>src/workflow.ts"]
  R -->|"check, remediate, progress"| A
```

| Component | Responsibility |
| --- | --- |
| **UI** | One HTML file, bundled into the Worker. Creates a random org id, keeps it in `localStorage`, and polls for state while a rollout runs. |
| **Worker** | Serves the UI, checks the org id format, refuses WebSockets, applies rate limits and routes the request to the org's agent. |
| **PolicyAgent** | Owns all of an org's state and is the only thing that changes it. |
| **Policy engine** | Pure functions with no I/O: inheritance, rule validation, evaluation and remediation. |
| **LLM module** | Builds the prompt, calls the model and parses its output defensively. `LLM_MODE=mock` swaps in a deterministic stand-in. |
| **RolloutWorkflow** | Runs a rollout as durable steps and calls back into the agent. |

## API

Every route takes `?org=<id>`. The id must be 6 to 40 lowercase letters, digits or hyphens.

| Route | Body | Effect |
| --- | --- | --- |
| `GET /api/state` | | Org state, plus each account's inherited policies and compliance |
| `POST /api/chat` | `message` | Asks the model. May add a proposal |
| `POST /api/approve` | `proposalId`, `mode` | Attaches the policy and starts a rollout. `mode` is `enforce` or `audit` (report only, the default) |
| `POST /api/reject` | `proposalId` | Drops a proposal |
| `POST /api/detach` | `policyId` | Removes a policy and stops its rollout |
| `POST /api/reset` | | Stops rollouts and restores the sample org |

## From request to rollout

```mermaid
sequenceDiagram
  actor Admin
  participant Agent as PolicyAgent
  participant AI as Workers AI
  participant WF as RolloutWorkflow
  Admin->>Agent: chat "Finance data must stay in the US"
  Agent->>AI: org tree, policies, computed compliance, message
  AI-->>Agent: reply and proposed rule
  Agent->>Agent: check OU and rule, count affected accounts
  Agent-->>Admin: pending proposal
  Admin->>Agent: approve (enforce)
  Agent->>Agent: save policy and rollout
  Agent->>WF: start
  loop each account under the OU
    WF->>Agent: checkAccount
    opt enforce mode and out of compliance
      WF->>Agent: remediateAccount
    end
    WF->>Agent: report progress
  end
  WF->>Agent: report complete
```

1. **Propose.** The prompt contains the org tree, active policies, and each account's settings and compliance, which code has already worked out. The model returns a reply and, optionally, a policy name, target OU and rule.
2. **Validate.** The agent checks that the OU exists, and `validateRule` accepts only the four known rule types with sensible values. Anything else becomes an explanation in chat.
3. **Approve.** The agent saves the policy and rollout and removes the proposal, all before it starts the Workflow. If the Workflow can't start, the agent undoes this.
4. **Roll out.** Each account gets a `check` step, then a `remediate` step if it's needed. A one-second pause between accounts makes progress visible in the demo.

## Policy model

An org is a tree of organizational units (OUs) that contain accounts. A policy attaches to one OU and applies to every account beneath it. An account's effective policies are those attached anywhere on its path to the root.

| Rule | Compliant when | Remediation |
| --- | --- | --- |
| `deny_public_buckets` | No R2 bucket is public | Makes all buckets private |
| `require_mfa` | MFA is enforced | Enforces MFA |
| `allowed_regions` | All data is in the listed regions | Drops other regions, or uses the first allowed one if none are left |
| `max_api_token_ttl_days` | The longest-lived token is within the limit | Lowers the limit on token lifetime |

Compliance is evaluated whenever state is read and isn't stored, so it can't go stale.

## State

Each org has its own `PolicyAgent`, so orgs share nothing. Its state is saved in the Durable Object's SQLite storage and survives eviction.

| Field | Limit |
| --- | --- |
| `units`, `accounts` | Fixed sample org |
| `policies` | 20 active |
| `proposals` | 10 pending |
| `rollouts` | Latest 20 |
| `audit` | Latest 100 entries |
| `chat` | Latest 40 messages, of which the model sees the last 10 |

## Overlapping requests

A Durable Object runs one piece of JavaScript at a time, but it can handle other requests while one is waiting on the model or on a Workflow starting. Two rules keep state correct:

- **Save decisions before waiting.** Approving removes the proposal first, so a second approval finds nothing to approve, and the first check always finds its policy.
- **Re-read state after waiting.** A chat reply is applied to current state, so it can't erase an approval made while the model was thinking. If the org was reset meanwhile, the reply is discarded.

`test/agent.test.ts` runs the real agent class through these sequences.

## Failure handling

| Failure | What happens |
| --- | --- |
| Rollout interrupted | Finished steps aren't repeated, so it resumes where it left off |
| Remediation fails | Retried up to 3 times with exponential backoff. If it still fails, the rollout is marked as an error |
| Progress reported twice | Ignored, because progress is recorded once per account |
| Policy detached or org reset mid-rollout | The Workflow is stopped, and late results are ignored. An account that can't be checked is marked skipped, not compliant |
| Model returns invalid JSON or an unknown rule or OU | No proposal is created |
| Model returns an empty or stub reply | With a valid proposal, code writes the summary. Otherwise the agent retries once, then asks the admin to rephrase |

## Security and limits

- **No login.** The random org id is the only thing protecting an org, so anyone who has it can read and change that org. That's acceptable for sample data but not for production.
- **Prompt injection.** A message can influence what the model proposes, but a proposal still has to pass validation and be approved.
- **WebSockets.** The Agents SDK lets connected clients write state by default. The Worker refuses WebSocket upgrades, and the agent marks any connection read-only.
- **Rate limits.** Each IP address gets 20 writes and 200 reads a minute. Limits are counted per Cloudflare location with a short delay, so a burst can get through. They aren't a hard cap on cost.
- **Output.** The UI escapes model and state text before showing it.

## What production would need

- Sign-in and roles, with the approver's identity in the audit log. It currently records only "admin".
- Real account data read through the Cloudflare API, in place of the sample org.
- An audit log kept in full, outside the agent's state.
- State pushed to the browser instead of polled, over authenticated, read-only WebSockets.
- A second approver for large rollouts in enforce mode, using the Workflow's `waitForApproval()`.
