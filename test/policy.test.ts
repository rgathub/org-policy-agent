import { test } from "node:test";
import assert from "node:assert/strict";
import { accountsUnder, effectivePolicies, evaluate, remediate, seedOrg, validateRule } from "../src/policy.ts";
import { parseOutput } from "../src/llm.ts";

const { units, accounts } = seedOrg();

test("a policy on an OU applies to every account beneath it", () => {
  const names = accountsUnder(units, accounts, "eng").map((a) => a.name).sort();
  assert.deepEqual(names, ["docs", "edge-prod", "marketing-site", "observability"]);
  assert.equal(accountsUnder(units, accounts, "root").length, accounts.length);
});

test("effective policies are inherited from ancestors only", () => {
  const rule = { type: "require_mfa" } as const;
  const pol = (id: string, ou: string) => ({ id, name: id, targetOu: ou, rule, createdAt: "", approvedBy: "admin" });
  const docs = accounts.find((a) => a.name === "docs")!;
  const eff = effectivePolicies(units, [pol("p-root", "root"), pol("p-eng", "eng"), pol("p-fin", "finance")], docs);
  assert.deepEqual(eff.map((p) => p.id), ["p-root", "p-eng"]);
});

test("rules from the model are validated before use", () => {
  assert.equal(validateRule({ type: "allowed_regions", regions: ["us", "mars"] }).ok, false);
  assert.equal(validateRule({ type: "max_api_token_ttl_days", days: 0 }).ok, false);
  assert.equal(validateRule({ type: "delete_everything" }).ok, false);
  assert.deepEqual(validateRule({ type: "allowed_regions", regions: ["US", "us"] }), { ok: true, rule: { type: "allowed_regions", regions: ["us"] } });
});

test("evaluate and remediate agree", () => {
  for (const rule of [{ type: "deny_public_buckets" }, { type: "require_mfa" }, { type: "allowed_regions", regions: ["us"] }, { type: "max_api_token_ttl_days", days: 30 }] as const) {
    for (const a of accounts) assert.equal(evaluate(rule, remediate(rule, a.config)).compliant, true, `${rule.type} on ${a.name}`);
  }
});

test("model output is parsed defensively", () => {
  assert.equal(parseOutput("not json at all").proposal, null);
  const out = parseOutput('Sure! {"reply":"ok","proposal":{"name":"x","targetOu":"eng","rule":{"type":"require_mfa"}}}');
  assert.equal(out.proposal?.targetOu, "eng");
});
