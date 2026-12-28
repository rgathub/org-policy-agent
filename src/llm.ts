import type { Account, OrgUnit, Policy } from "./policy.ts";
import { RULE_TYPES, describeRule } from "./policy.ts";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type ChatTurn = { role: "user" | "assistant"; content: string };

export type ModelOutput = {
  reply: string;
  proposal: null | { name: string; targetOu: string; rule: Record<string, unknown> };
};

const SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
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

function systemPrompt(units: OrgUnit[], accounts: Account[], policies: Policy[]): string {
  const tree = units
    .map((u) => {
      const accs = accounts.filter((a) => a.ou === u.id).map((a) => a.name);
      return `- ou "${u.id}" (${u.name}), parent: ${u.parent ?? "none"}${accs.length ? `, accounts: ${accs.join(", ")}` : ""}`;
    })
    .join("\n");
  const pol = policies.length
    ? policies.map((p) => `- "${p.name}" on ou "${p.targetOu}": ${describeRule(p.rule)}`).join("\n")
    : "- none yet";
  return `You are the policy assistant for a Cloudflare Organizations admin.
The org is a tree of organizational units (OUs). A policy attached to an OU applies to every account under it.

Org tree:
${tree}

Active policies:
${pol}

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
For questions about the org or existing policies, answer from the data above with proposal null.
Keep "reply" under 60 words.`;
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
  const res = (await env.AI.run(MODEL as keyof AiModels, {
    messages,
    response_format: { type: "json_schema", json_schema: SCHEMA },
    max_tokens: 400,
    temperature: 0.2,
  } as never)) as { response?: unknown };
  return parseOutput(res.response);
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
