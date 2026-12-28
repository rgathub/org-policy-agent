import { test } from "node:test";
import assert from "node:assert/strict";
import { accountsUnder, effectivePolicies, evaluate, remediate, seedOrg, validateRule } from "../src/policy.ts";
import { askModel, isStub, parseOutput, systemPrompt } from "../src/llm.ts";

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

test("the prompt gives the model computed compliance, not just account names", () => {
  assert.doesNotMatch(systemPrompt(units, accounts, []), /^- .*: OUT OF COMPLIANCE/m);
  const mfa = { id: "p", name: "Require MFA", targetOu: "eng", rule: { type: "require_mfa" }, createdAt: "", approvedBy: "admin" } as const;
  const prompt = systemPrompt(units, accounts, [mfa]);
  assert.match(prompt, /^- docs: OUT OF COMPLIANCE with "Require MFA"/m);
  assert.match(prompt, /^- reseller-eu: no violations/m); // fails MFA too, but the policy is not inherited there
});

test("stub replies are detected and retried once", async () => {
  assert.equal(isStub("", 2), true);
  assert.equal(isStub("Certainly", 2), true);
  assert.equal(isStub("docs and reseller-eu.", 2), false); // short but a real answer
  assert.equal(isStub("すべて準拠しています", 2), false); // no spaces between words
  assert.equal(isStub("Limited to US", 4), true); // too thin to describe a proposal

  const fakeAi = (replies: string[]) => {
    let calls = 0;
    const AI = { run: async () => ({ response: { reply: replies[calls++], proposal: null } }) } as unknown as Ai;
    return { AI, calls: () => calls };
  };
  const ok = fakeAi(["All", "No accounts are out of compliance."]);
  assert.equal((await askModel(ok, units, accounts, [], [], "who?")).reply, "No accounts are out of compliance.");
  const stuck = fakeAi(["", "All", "never reached"]);
  assert.match((await askModel(stuck, units, accounts, [], [], "who?")).reply, /rephrase/);
  assert.equal(stuck.calls(), 2);
});
