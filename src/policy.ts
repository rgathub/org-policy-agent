// Policy engine for a Cloudflare-Organizations-style hierarchy.
// An org is a tree of organizational units (OUs) that contain accounts.
// A policy is attached to an OU and is inherited by every account beneath it.
// The LLM only ever *proposes* policies; this module validates and evaluates them
// deterministically, so a model mistake can never change an account by itself.

export type AccountConfig = {
  publicBuckets: string[]; // R2 buckets with public access enabled
  mfaEnforced: boolean; // dashboard members must use MFA
  regions: string[]; // regions the account's data is stored in
  maxApiTokenTtlDays: number; // longest-lived API token in the account
};

export type Account = { id: string; name: string; ou: string; config: AccountConfig };
export type OrgUnit = { id: string; name: string; parent: string | null };

export type PolicyRule =
  | { type: "deny_public_buckets" }
  | { type: "require_mfa" }
  | { type: "allowed_regions"; regions: string[] }
  | { type: "max_api_token_ttl_days"; days: number };

export type Policy = {
  id: string;
  name: string;
  targetOu: string;
  rule: PolicyRule;
  createdAt: string;
  approvedBy: string;
};

export type Finding = { accountId: string; policyId: string; compliant: boolean; detail: string; skipped?: boolean };

export const RULE_TYPES = [
  "deny_public_buckets",
  "require_mfa",
  "allowed_regions",
  "max_api_token_ttl_days",
] as const;

const KNOWN_REGIONS = ["us", "eu", "apac", "fedramp"];

/** Validate an untrusted rule (from the model or a client). Returns a clean rule or an error. */
export function validateRule(raw: unknown): { ok: true; rule: PolicyRule } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "rule must be an object" };
  const r = raw as Record<string, unknown>;
  switch (r.type) {
    case "deny_public_buckets":
    case "require_mfa":
      return { ok: true, rule: { type: r.type } };
    case "allowed_regions": {
      const regions = Array.isArray(r.regions) ? r.regions.map((x) => String(x).toLowerCase()) : [];
      const bad = regions.filter((x) => !KNOWN_REGIONS.includes(x));
      if (regions.length === 0) return { ok: false, error: "allowed_regions needs at least one region" };
      if (bad.length) return { ok: false, error: `unknown region(s): ${bad.join(", ")}` };
      return { ok: true, rule: { type: "allowed_regions", regions: [...new Set(regions)] } };
    }
    case "max_api_token_ttl_days": {
      const days = Number(r.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650)
        return { ok: false, error: "days must be a whole number between 1 and 3650" };
      return { ok: true, rule: { type: "max_api_token_ttl_days", days } };
    }
    default:
      return { ok: false, error: `unsupported rule type: ${String(r.type)}` };
  }
}

/** All OUs at or below `ouId`. */
export function descendantOus(units: OrgUnit[], ouId: string): Set<string> {
  const out = new Set<string>([ouId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const u of units) {
      if (u.parent && out.has(u.parent) && !out.has(u.id)) {
        out.add(u.id);
        grew = true;
      }
    }
  }
  return out;
}

/** Accounts a policy attached to `ouId` applies to (inheritance down the tree). */
export function accountsUnder(units: OrgUnit[], accounts: Account[], ouId: string): Account[] {
  const ous = descendantOus(units, ouId);
  return accounts.filter((a) => ous.has(a.ou));
}

/** Path from the root to an OU, used to compute effective (inherited) policies. */
export function ouPath(units: OrgUnit[], ouId: string): string[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  const path: string[] = [];
  let cur = byId.get(ouId);
  while (cur) {
    path.unshift(cur.id);
    cur = cur.parent ? byId.get(cur.parent) : undefined;
  }
  return path;
}

export function effectivePolicies(units: OrgUnit[], policies: Policy[], account: Account): Policy[] {
  const path = new Set(ouPath(units, account.ou));
  return policies.filter((p) => path.has(p.targetOu));
}

export function evaluate(rule: PolicyRule, c: AccountConfig): { compliant: boolean; detail: string } {
  switch (rule.type) {
    case "deny_public_buckets":
      return c.publicBuckets.length === 0
        ? { compliant: true, detail: "no public buckets" }
        : { compliant: false, detail: `public buckets: ${c.publicBuckets.join(", ")}` };
    case "require_mfa":
      return c.mfaEnforced
        ? { compliant: true, detail: "MFA enforced" }
        : { compliant: false, detail: "MFA not enforced for members" };
    case "allowed_regions": {
      const bad = c.regions.filter((r) => !rule.regions.includes(r));
      return bad.length === 0
        ? { compliant: true, detail: `data in ${c.regions.join(", ")}` }
        : { compliant: false, detail: `data outside allowed regions: ${bad.join(", ")}` };
    }
    case "max_api_token_ttl_days":
      return c.maxApiTokenTtlDays <= rule.days
        ? { compliant: true, detail: `longest token ${c.maxApiTokenTtlDays}d` }
        : { compliant: false, detail: `token lives ${c.maxApiTokenTtlDays}d (limit ${rule.days}d)` };
  }
}

/** Bring an account into compliance with a rule (what "remediate" would do). */
export function remediate(rule: PolicyRule, c: AccountConfig): AccountConfig {
  switch (rule.type) {
    case "deny_public_buckets":
      return { ...c, publicBuckets: [] };
    case "require_mfa":
      return { ...c, mfaEnforced: true };
    case "allowed_regions":
      return { ...c, regions: c.regions.filter((r) => rule.regions.includes(r)).length ? c.regions.filter((r) => rule.regions.includes(r)) : [rule.regions[0]] };
    case "max_api_token_ttl_days":
      return { ...c, maxApiTokenTtlDays: Math.min(c.maxApiTokenTtlDays, rule.days) };
  }
}

export function describeRule(rule: PolicyRule): string {
  switch (rule.type) {
    case "deny_public_buckets":
      return "Deny public R2 buckets";
    case "require_mfa":
      return "Require MFA for all members";
    case "allowed_regions":
      return `Keep data in: ${rule.regions.join(", ")}`;
    case "max_api_token_ttl_days":
      return `API tokens expire within ${rule.days} days`;
  }
}

export function seedOrg(): { units: OrgUnit[]; accounts: Account[] } {
  const units: OrgUnit[] = [
    { id: "root", name: "Acme Corp", parent: null },
    { id: "eng", name: "Engineering", parent: "root" },
    { id: "eng-platform", name: "Platform", parent: "eng" },
    { id: "eng-web", name: "Web", parent: "eng" },
    { id: "finance", name: "Finance", parent: "root" },
    { id: "partners", name: "Partners", parent: "root" },
  ];
  const cfg = (p: Partial<AccountConfig>): AccountConfig => ({
    publicBuckets: [],
    mfaEnforced: true,
    regions: ["us"],
    maxApiTokenTtlDays: 30,
    ...p,
  });
  const accounts: Account[] = [
    { id: "acc-edge", name: "edge-prod", ou: "eng-platform", config: cfg({ regions: ["us", "eu"] }) },
    { id: "acc-obs", name: "observability", ou: "eng-platform", config: cfg({ maxApiTokenTtlDays: 365 }) },
    { id: "acc-site", name: "marketing-site", ou: "eng-web", config: cfg({ publicBuckets: ["assets-public"] }) },
    { id: "acc-docs", name: "docs", ou: "eng-web", config: cfg({ publicBuckets: ["docs-static"], mfaEnforced: false }) },
    { id: "acc-ledger", name: "ledger", ou: "finance", config: cfg({ regions: ["us", "apac"] }) },
    { id: "acc-billing", name: "billing-exports", ou: "finance", config: cfg({ publicBuckets: ["invoices-tmp"], maxApiTokenTtlDays: 90 }) },
    { id: "acc-reseller", name: "reseller-eu", ou: "partners", config: cfg({ regions: ["eu"], mfaEnforced: false }) },
  ];
  return { units, accounts };
}
