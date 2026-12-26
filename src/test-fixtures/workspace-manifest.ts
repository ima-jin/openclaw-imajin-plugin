/** Synthetic public DIDs only. Expectations intentionally do not import the policy. */
export const agentDid = "did:imajin:fixture-agent";
export const personalDid = "did:imajin:fixture-person";
export const orgDid = "did:imajin:fixture-org";
export const memberDid = "did:imajin:fixture-member";
export const unrelatedDid = "did:imajin:fixture-unrelated";
export const personalContext = { agentDid, servedPrincipal: { kind: "personal", did: personalDid } } as const;
export const orgContext = { agentDid, servedPrincipal: { kind: "org", did: orgDid }, memberDid } as const;

export const approvedCategories = [
  { category: "scratch", path: "scratch/notes.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "memory", path: "MEMORY.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "soul", path: "SOUL.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "daily-log", path: "memory/2026-12-26.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "agent-instructions", path: "AGENTS.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "bring-up", path: "SETUP.md", personalOwner: agentDid, orgOwner: agentDid },
  { category: "skill", path: "skills/review/SKILL.md", personalOwner: personalDid, orgOwner: orgDid },
  { category: "brief", path: "briefs/work.md", personalOwner: personalDid, orgOwner: orgDid },
  { category: "draft", path: "drafts/work.md", personalOwner: personalDid, orgOwner: orgDid },
  { category: "member-private", path: "USER.md", personalOwner: personalDid, orgOwner: memberDid },
  { category: "principal-policy", path: "AGENTS.md", personalOwner: personalDid, orgOwner: orgDid },
] as const;

export const refusedCategories: readonly unknown[] = [
  "unknown", "mixed-owner", "unclassified", "", "MEMORY.md", "staff-private-org",
  "constructor", "__proto__", "toString", null, undefined, 1, {},
];

export const unsafePaths: readonly unknown[] = [
  "", null, undefined, 3, {}, "/root.md", "//server/share.md",
  "C:/root.md", "C:root.md", String.raw`\\server\share.md`, String.raw`a\b.md`,
  "../outside.md", "a/../b.md", "./a.md", "a/./b.md", "a//b.md", "a/",
  "a\u0000.md", "a\n.md", "a\r.md", "a\t.md", "a\u007f.md", "a\u0085.md",
  "a.md\n", "a.md\r\n", "a.md\u2028", "a.md\u2029",
  "cafe\u0301.md", "caf\u00e9.md", "a\u202e.md", "a\ud800.md",
  "a:b.md", "a?b.md", "a*b.md", "a<b.md", "a>b.md", "a|b.md", 'a"b.md',
  "a/%2e%2e/b.md", "a/%252e%252e/b.md", "a/ leading.md", "a/trailing ",
  "a/file.", "CON", "con.md", "PrN.txt", "AUX", "NUL.md", "COM0.md", "com9", "LPT1.md", "CON .txt",
  "a".repeat(256), ["a".repeat(255), "b".repeat(255), "c".repeat(255), "d".repeat(255), "e"].join("/"),
];

export const excludedPaths = [
  ".git/config", ".env", ".env.local", "skills/.env.production", ".ssh/id_ed25519",
  ".config/imajin/store.json", ".openclaw/openclaw.json", ".next/cache/data",
  "skills/.hidden.md", "node_modules/pkg/file.md", "DIST/file.md", "build/file.md",
  "coverage/lcov.info", "cache/data", "caches/data", "tmp/data", "temp/data",
  "secrets/data", "credentials/data", "auth/data", "tokens/data", "openclaw.json",
  "auth.json", "credentials.json", "tokens.json", "config.json", "auth-profiles.json", "service-account.json",
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
  "imajin-keys-main.json", "skills/IMAJIN-KEYS-STAFF.JSON", "id_rsa", "id_dsa",
  "id_ecdsa", "id_ed25519", "id_ed25519.pub", "agent.pem", "agent.key",
  "agent.p12", "agent.pfx", "agent.keystore",
];
