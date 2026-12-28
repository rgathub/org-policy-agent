import type { Account, OrgUnit, Policy } from "./policy.ts";
import { RULE_TYPES, describeRule, effectivePolicies, evaluate } from "./policy.ts";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type ChatTurn = { role: "user" | "assistant"; content: string };

export type ModelOutput = {
  reply: string;
  proposal: null | { name: string; targetOu: string; rule: Record<string, unknown> };
};

const SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string", description: "One to three complete sentences shown to the admin in chat", minLength: 20 },
    proposal: {
      type: ["object", "null"],
      properties: {
        name: { type: "string" },
        targetOu: { type: "string" },
        rule: {
          type: "object",
          properties: {
            type: { type: "string", enum: [...RULE_TYPES] },
            regions: { type: "array", items: { type: "string" } },
            days: { type: "integer" },
          },
          required: ["type"],
        },
      },
      required: ["name", "targetOu", "rule"],
    },
  },
  required: ["reply", "proposal"],
};

export function systemPrompt(units: OrgUnit[], accounts: Account[], policies: Policy[]): string {
  const tree = units
    .map((u) => {
      const accs = accounts.filter((a) => a.ou === u.id).map((a) => a.name);
      return `- ou "${u.id}" (${u.name}), parent: ${u.parent ?? "none"}${accs.length ? `, accounts: ${accs.join(", ")}` : ""}`;
    })
    .join("\n");
  const pol = policies.length
    ? policies.map((p) => `- "${p.name}" on ou "${p.targetOu}": ${describeRule(p.rule)}`).join("\n")
    : "- none yet";
  // Compliance is computed here, not by the model, so it only has to report it.
  const status = accounts
    .map((a) => {
      const failed = effectivePolicies(units, policies, a)
        .map((p) => ({ name: p.name, ...evaluate(p.rule, a.config) }))
        .filter((c) => !c.compliant);
      const c = a.config;
      const settings = `public buckets: ${c.publicBuckets.join(", ") || "none"}; MFA ${c.mfaEnforced ? "enforced" : "not enforced"}; data in ${c.regions.join(", ")}; longest API token ${c.maxApiTokenTtlDays} days`;
      return `- ${a.name}: ${failed.length ? `OUT OF COMPLIANCE with ${failed.map((f) => `"${f.name}" (${f.detail})`).join(", ")}` : "no violations"}. Settings: ${settings}`;
    })
    .join("\n");
  return `You are the policy assistant for a Cloudflare Organizations admin.
The org is a tree of organizational units (OUs). A policy attached to an OU applies to every account under it.

Org tree:
${tree}

Active policies:
${pol}

Account status (already checked against the active policies):
${status}

Supported rule types (use exactly these):
- deny_public_buckets: no R2 bucket may have public access
- require_mfa: every dashboard member must use MFA
- allowed_regions: data may only live in the listed regions; field "regions" from [us, eu, apac, fedramp]
- max_api_token_ttl_days: API tokens must expire within field "days"

Respond with JSON only: {"reply": string, "proposal": object or null}.
When the admin asks for a guardrail, set "proposal" to {name, targetOu, rule} where targetOu is an OU id from the tree.
Pick the narrowest OU that matches what they asked for. Never invent OU ids or rule types.
If the request is unclear or not supported, set proposal to null and ask a short clarifying question in "reply".
Policies are never applied by you: the admin approves each proposal first. Say so briefly when you propose one.
For questions about the org, compliance or existing policies, answer from the data above with proposal null.
Compliance is only measured against active policies. If asked who is out of compliance, name exactly the accounts marked OUT OF COMPLIANCE and why.
If there are no active policies, say nothing is out of compliance because no policies are active yet, then mention risky settings worth a guardrail.
"reply" is what the admin reads in chat: write one to three complete, friendly sentences, under 60 words. Never reply with a single word or fragment.
When you propose a policy, "reply" must say what it does, which OU it covers, and that it needs the admin's approval.`;
}

export async function askModel(
  env: { AI: Ai; LLM_MODE?: string },
  units: OrgUnit[],
  accounts: Account[],
  policies: Policy[],
  history: ChatTurn[],
  message: string,
): Promise<ModelOutput> {
  if (env.LLM_MODE === "mock") return mockModel(units, message);
  const messages = [
    { role: "system", content: systemPrompt(units, accounts, policies) },
    ...history.slice(-10),
    { role: "user", content: message },
  ];
  const ask = async () => {
    const res = (await env.AI.run(MODEL as keyof AiModels, {
      messages,
      response_format: { type: "json_schema", json_schema: SCHEMA },
      max_tokens: 400,
      temperature: 0.2,
    } as never)) as { response?: unknown };
    return parseOutput(res.response);
  };
  let out = await ask();
  // The model occasionally answers a question with "" or "All". Retry once, then admit it.
  if (!out.proposal && isStub(out.reply, 2)) out = await ask();
  if (!out.proposal && isStub(out.reply, 2)) out.reply = "I couldn't put together a useful answer. Could you rephrase that?";
  return out;
}

/**
 * True for replies too short to mean anything, such as "" or "Certainly".
 * Words are only counted in ASCII text, since some languages don't put spaces between them.
 */
export function isStub(reply: string, minWords: number): boolean {
  const text = reply.trim();
  if (!text) return true;
  return /^[\x20-\x7e\s]*$/.test(text) && text.split(/\s+/).length < minWords;
}

export function parseOutput(raw: unknown): ModelOutput {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      obj = m ? JSON.parse(m[0]) : null;
    } catch {
      obj = null;
    }
    if (!obj) return { reply: raw.slice(0, 500), proposal: null };
  }
  const o = (obj ?? {}) as Record<string, unknown>;
  const p = o.proposal as Record<string, unknown> | null | undefined;
  return {
    reply: typeof o.reply === "string" ? o.reply : "I couldn't read that. Could you rephrase?",
    proposal:
      p && typeof p === "object" && typeof p.targetOu === "string" && p.rule && typeof p.rule === "object"
        ? { name: String(p.name ?? "Untitled policy"), targetOu: p.targetOu, rule: p.rule as Record<string, unknown> }
        : null,
  };
}

/** Deterministic stand-in for local development without Workers AI credentials. */
function mockModel(units: OrgUnit[], message: string): ModelOutput {
  const m = message.toLowerCase();
  const ou = units.find((u) => m.includes(u.name.toLowerCase()) || m.includes(u.id))?.id ?? "root";
  if (m.includes("public") && m.includes("bucket"))
    return { reply: "Proposed a policy denying public buckets. Approve it to roll it out.", proposal: { name: "No public buckets", targetOu: ou, rule: { type: "deny_public_buckets" } } };
  if (m.includes("mfa"))
    return { reply: "Proposed requiring MFA. Approve it to roll it out.", proposal: { name: "Require MFA", targetOu: ou, rule: { type: "require_mfa" } } };
  const days = m.match(/(\d+)\s*day/);
  if (m.includes("token") && days)
    return { reply: `Proposed a ${days[1]}-day token limit.`, proposal: { name: "Token lifetime", targetOu: ou, rule: { type: "max_api_token_ttl_days", days: Number(days[1]) } } };
  if (m.includes("region"))
    return { reply: "Proposed a region restriction.", proposal: { name: "Data residency", targetOu: ou, rule: { type: "allowed_regions", regions: ["us", "eu"].filter((r) => m.includes(r)) } } };
  return { reply: "(mock) I can propose: deny public buckets, require MFA, allowed regions, or token lifetimes.", proposal: null };
}
