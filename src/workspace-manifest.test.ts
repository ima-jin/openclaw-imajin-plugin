import { describe, expect, it } from "vitest";
import {
  WORKSPACE_CATEGORY_OWNERS, WORKSPACE_SCHEMA_VERSION, renameWorkspacePath,
  validateWorkspaceAccessObservation, workspaceBinding, workspaceCacheKey,
  workspaceCategoryOwner, workspaceManifest,
} from "./workspace-manifest.js";
import { workspacePath } from "./workspace-path.js";
import {
  agentDid, approvedCategories, excludedPaths, memberDid, orgContext, orgDid,
  personalContext, personalDid, refusedCategories, unrelatedDid, unsafePaths,
} from "./test-fixtures/workspace-manifest.js";

const personalBinding = { ...personalContext, workspaceId: "primary", workspaceOwnerDid: personalDid };
const orgBinding = { ...orgContext, workspaceId: "primary", workspaceOwnerDid: orgDid };
const selfBinding = { ...personalBinding, workspaceOwnerDid: agentDid };
const memberBinding = { ...orgBinding, workspaceOwnerDid: memberDid };
const entry = { kind: "file", category: "brief", path: "briefs/work.md", assetId: "asset-1", ownerDid: personalDid } as const;
const manifest = { schemaVersion: 1, binding: personalBinding, entries: [entry] };

describe("approved C1 category ownership", () => {
  it("covers the entire approved table, independently of its implementation", () => {
    expect(Object.keys(WORKSPACE_CATEGORY_OWNERS).sort()).toEqual(approvedCategories.map(row => row.category).sort());
    expect(Object.isFrozen(WORKSPACE_CATEGORY_OWNERS)).toBe(true);
  });

  for (const [name, context, ownerField] of [
    ["personal", personalContext, "personalOwner"],
    ["org", orgContext, "orgOwner"],
  ] as const) {
    describe(name, () => {
      it.each(approvedCategories)("binds $category explicitly", row => {
        const ownerDid = row[ownerField];
        expect(workspaceCategoryOwner(context, row.category)).toBe(ownerDid);
        const binding = { ...context, workspaceId: "primary", workspaceOwnerDid: ownerDid };
        const item = { ...entry, path: row.path, ownerDid, category: row.category };
        expect(workspaceManifest({ ...manifest, binding, entries: [item] }, binding).byPath[row.path]).toEqual(item);
      });
      it.each(approvedCategories)("rejects every wrong owner for $category without fallback", row => {
        for (const ownerDid of [agentDid, context.servedPrincipal.did, memberDid, unrelatedDid]) {
          if (ownerDid === row[ownerField]) continue;
          const binding = { ...context, workspaceId: "primary", workspaceOwnerDid: ownerDid };
          expect(() => workspaceManifest({
            ...manifest, binding, entries: [{ ...entry, category: row.category, ownerDid }],
          }, binding)).toThrow();
        }
      });
      it.each(refusedCategories)("refuses unclassified category %j", value => {
        expect(() => workspaceCategoryOwner(context, value)).toThrow("Unclassified");
        const binding = { ...context, workspaceId: "primary", workspaceOwnerDid: context.servedPrincipal.did };
        expect(() => workspaceManifest({
          ...manifest, binding, entries: [{ ...entry, ownerDid: binding.workspaceOwnerDid, category: value }],
        }, binding)).toThrow("Unclassified");
      });
    });
  }

  it("does not infer ownership from AGENTS/USER/MEMORY filenames", () => {
    expect(workspaceCategoryOwner(personalContext, "agent-instructions")).toBe(agentDid);
    expect(workspaceCategoryOwner(personalContext, "principal-policy")).toBe(personalDid);
    for (const path of ["AGENTS.md", "USER.md", "MEMORY.md"]) {
      expect(workspaceManifest({ ...manifest, entries: [{ ...entry, path }] }, personalBinding).byPath[path].ownerDid).toBe(personalDid);
    }
  });

  it("requires a member binding for staff-private files, never defaulting to the org", () => {
    const withoutMember = { agentDid, servedPrincipal: orgContext.servedPrincipal };
    expect(() => workspaceCategoryOwner(withoutMember, "member-private")).toThrow("explicit member");
    const binding = { ...withoutMember, workspaceId: "primary", workspaceOwnerDid: orgDid };
    expect(() => workspaceManifest({
      ...manifest, binding, entries: [{ ...entry, ownerDid: orgDid, category: "member-private" }],
    }, binding)).toThrow("explicit member");
  });
});

describe("strict workspace bindings", () => {
  it.each([
    null, [], 1, {}, new Date(), Object.create({ ...personalBinding }),
    { ...personalBinding, extra: true }, { ...personalBinding, agentDid: "" },
    { ...personalBinding, agentDid: "did:other:agent" },
    { ...personalBinding, agentDid: `${agentDid}\n` },
    { ...personalBinding, agentDid: `did:imajin:${"a".repeat(129)}` },
    { ...personalBinding, servedPrincipal: null },
    { ...personalBinding, servedPrincipal: { kind: "agent", did: personalDid } },
    { ...personalBinding, servedPrincipal: { kind: "personal", did: "" } },
    { ...personalBinding, servedPrincipal: { kind: "personal", did: agentDid } },
    { ...personalBinding, servedPrincipal: { ...personalContext.servedPrincipal, token: "fake" } },
    { ...personalBinding, memberDid: unrelatedDid },
    { ...personalBinding, memberDid: agentDid },
    { ...personalBinding, memberDid: null },
    { ...orgBinding, memberDid: orgDid }, { ...orgBinding, memberDid: agentDid },
    { ...personalBinding, workspaceOwnerDid: unrelatedDid },
    { ...personalBinding, workspaceOwnerDid: "" },
    { ...personalBinding, workspaceId: "" }, { ...personalBinding, workspaceId: "../escape" },
    { ...personalBinding, workspaceId: "primary\n" },
    { ...personalBinding, workspaceId: "a".repeat(129) },
  ])("rejects malformed or unrelated binding %j", value => {
    expect(() => workspaceBinding(value)).toThrow();
    expect(() => workspaceCacheKey(value)).toThrow();
  });

  it("supports the explicitly bound personal member and null-prototype JSON records", () => {
    expect(workspaceBinding({ ...personalBinding, memberDid: personalDid }).memberDid).toBe(personalDid);
    expect(workspaceBinding(Object.assign(Object.create(null), personalBinding))).toEqual(personalBinding);
  });

  it.each([null, [], {}, { ...personalContext, actAs: orgDid }])("rejects invalid category context %j", value => {
    expect(() => workspaceCategoryOwner(value, "scratch")).toThrow();
  });

  it("copies and freezes the selected binding, with value-free diagnostics", () => {
    const input = { ...personalBinding, servedPrincipal: { kind: "personal", did: String(personalDid) } };
    const result = workspaceBinding(input);
    input.servedPrincipal.did = "did:imajin:changed";
    expect(result.servedPrincipal.did).toBe(personalDid);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.servedPrincipal)).toBe(true);
    expect(() => workspaceBinding({ ...personalBinding, agentDid: "fake-sensitive-marker" }))
      .toThrow("Invalid workspace DID");
  });
});

describe("portable relative paths and exclusions", () => {
  it.each(unsafePaths)("rejects unsafe path %j rather than normalizing", value => {
    expect(() => workspacePath(value)).toThrow();
    expect(() => workspaceManifest({ ...manifest, entries: [{ ...entry, path: value }] }, personalBinding)).toThrow();
  });
  it.each(excludedPaths)("excludes %s at any depth and in any category", path => {
    for (const prefix of ["", "skills/review/"]) {
      expect(() => workspacePath(prefix + path)).toThrow();
      for (const row of approvedCategories) {
        const binding = { ...personalBinding, workspaceOwnerDid: row.personalOwner };
        expect(() => workspaceManifest({
          ...manifest, binding, entries: [{ ...entry, category: row.category, ownerDid: row.personalOwner, path: prefix + path }],
        }, binding)).toThrow();
      }
    }
  });
  it.each(["AGENTS.md", "memory/2026-12-26.md", "skills/review/SKILL.md", "briefs/A draft-v1_2.md", "a".repeat(255)])(
    "preserves allowed path bytes: %s", path => expect(workspacePath(path)).toBe(path),
  );
  it("accepts the total path length boundary", () => {
    const path = ["a".repeat(255), "b".repeat(255), "c".repeat(255), "d".repeat(254), "e"].join("/");
    expect(path).toHaveLength(1024);
    expect(workspacePath(path)).toBe(path);
  });
});

describe("owner-scoped manifest and stable asset index", () => {
  it("indexes both directions and returns immutable detached data", () => {
    const input = { ...manifest, entries: [{ ...entry, assetId: String(entry.assetId) }] };
    const index = workspaceManifest(input, personalBinding);
    input.entries[0].assetId = "changed";
    expect(index.byPath[entry.path].assetId).toBe("asset-1");
    expect(index.byAssetId["asset-1"]).toBe(entry.path);
    for (const part of [index, index.manifest, index.manifest.entries, index.manifest.entries[0], index.byPath, index.byAssetId]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it("retains asset identity, category, owner and cache namespace on rename", () => {
    const before = workspaceManifest(manifest, personalBinding);
    const after = renameWorkspacePath(before, entry.path, "briefs/renamed.md");
    expect(after.byPath[entry.path]).toBeUndefined();
    expect(after.byPath["briefs/renamed.md"]).toEqual({ ...entry, path: "briefs/renamed.md" });
    expect(after.byAssetId["asset-1"]).toBe("briefs/renamed.md");
    expect(workspaceCacheKey(after.manifest.binding)).toBe(workspaceCacheKey(before.manifest.binding));
    expect(before.byPath[entry.path]).toEqual(entry);
    expect(renameWorkspacePath(after, "briefs/renamed.md", "BRIEFS/Renamed.md").byAssetId["asset-1"]).toBe("BRIEFS/Renamed.md");
  });

  it("does not deduplicate logical files by bytes, names or another owner's asset ID", () => {
    // The contract has no byte/CID identity: identical content must not collapse aliases.
    const entries = [entry, { ...entry, path: "briefs/copy.md", assetId: "asset-2" }];
    const index = workspaceManifest({ ...manifest, entries }, personalBinding);
    expect(Object.keys(index.byAssetId)).toHaveLength(2);
    const other = workspaceManifest({
      ...manifest, binding: orgBinding, entries: [{ ...entry, ownerDid: orgDid }],
    }, orgBinding);
    expect(other.byAssetId["asset-1"]).toBe(entry.path);
    expect(workspaceCacheKey(other.manifest.binding)).not.toBe(workspaceCacheKey(index.manifest.binding));
  });

  it("handles prototype-like aliases without prototype lookup", () => {
    const index = workspaceManifest({
      ...manifest, entries: [{ ...entry, path: "__proto__", assetId: "constructor" }],
    }, personalBinding);
    expect(index.byPath.__proto__.assetId).toBe("constructor");
    expect(index.byAssetId.constructor).toBe("__proto__");
  });

  it.each([
    { path: entry.path, assetId: "asset-2" },
    { path: "BRIEFS/WORK.MD", assetId: "asset-2" },
    { path: "briefs/copy.md", assetId: "asset-1" },
    { path: "briefs", assetId: "asset-2" },
    { path: "BRIEFS/WORK.MD/child.md", assetId: "asset-2" },
  ])("rejects path/alias/file-directory collision %j regardless of order", change => {
    for (const entries of [[entry, { ...entry, ...change }], [{ ...entry, ...change }, entry]]) {
      expect(() => workspaceManifest({ ...manifest, entries }, personalBinding)).toThrow();
    }
  });

  it.each([
    null, {}, [], { ...manifest, schemaVersion: 2 }, { ...manifest, schemaVersion: "1" },
    { ...manifest, entries: null }, { ...manifest, entries: {} },
    { ...manifest, token: "fake" }, { ...manifest, binding: null },
  ])("rejects malformed manifest %j", value => {
    expect(() => workspaceManifest(value, personalBinding)).toThrow();
  });

  it.each([
    null, [], {}, { ...entry, extra: true },
    { ...entry, kind: "symlink" }, { ...entry, kind: "submodule" }, { ...entry, kind: "directory" },
    { ...entry, kind: "fifo" }, { ...entry, kind: "socket" }, { ...entry, kind: "device" },
    { ...entry, assetId: "" }, { ...entry, assetId: "a".repeat(129) },
    { ...entry, assetId: "../asset" }, { ...entry, assetId: 1 },
    { ...entry, assetId: "asset-1\n" },
    { ...entry, ownerDid: agentDid }, { ...entry, ownerDid: unrelatedDid },
    { ...entry, ownerDid: "" }, { ...entry, category: "memory" },
  ])("refuses invalid entry %j", value => {
    expect(() => workspaceManifest({ ...manifest, entries: [value] }, personalBinding)).toThrow();
  });

  it("admits an empty workspace without manufacturing an entry", () => {
    expect(workspaceManifest({ ...manifest, entries: [] }, personalBinding).manifest.entries).toEqual([]);
  });

  it.each(["missing.md", "../outside.md"])("rejects invalid rename source %s", from => {
    expect(() => renameWorkspacePath(workspaceManifest(manifest, personalBinding), from, "new.md")).toThrow();
  });
  it.each(["../outside.md", ".env", "CON"])("rejects invalid rename target %s", to => {
    expect(() => renameWorkspacePath(workspaceManifest(manifest, personalBinding), entry.path, to)).toThrow();
  });
  it("does not rename onto another existing logical asset", () => {
    const index = workspaceManifest({
      ...manifest, entries: [entry, { ...entry, path: "target.md", assetId: "asset-2" }],
    }, personalBinding);
    expect(() => renameWorkspacePath(index, entry.path, "target.md")).toThrow("colliding");
  });
});

describe("cache namespace and independently selected expected context", () => {
  const alternatives = [
    selfBinding, orgBinding, memberBinding,
    { ...personalBinding, workspaceId: "secondary" },
    { ...personalBinding, agentDid: "did:imajin:another-agent" },
    { ...personalBinding, servedPrincipal: { kind: "org", did: personalDid } },
    { ...personalBinding, memberDid: personalDid },
    { ...selfBinding, servedPrincipal: { kind: "personal", did: unrelatedDid } },
    { ...memberBinding, memberDid: unrelatedDid, workspaceOwnerDid: unrelatedDid },
  ];
  it.each(alternatives)("cannot reuse the personal owner's namespace: %j", binding => {
    expect(workspaceCacheKey(binding)).not.toBe(workspaceCacheKey(personalBinding));
    expect(() => workspaceManifest(manifest, binding)).toThrow("context mismatch");
  });
  it("encodes a versioned tuple rather than concatenating ambiguous fields", () => {
    expect(JSON.parse(workspaceCacheKey(personalBinding))).toEqual([
      "imajin-workspace", WORKSPACE_SCHEMA_VERSION, agentDid, "personal", personalDid, null, personalDid, "primary",
    ]);
    expect(workspaceCacheKey({ ...personalBinding, agentDid: "did:imajin:a_b", workspaceId: "c" }))
      .not.toBe(workspaceCacheKey({ ...personalBinding, agentDid: "did:imajin:a", workspaceId: "b_c" }));
  });
  it("isolates agent truth by principal view even when both owners remain the same agent", () => {
    const orgSelf = { ...orgBinding, workspaceOwnerDid: agentDid };
    expect(workspaceCacheKey(orgSelf)).not.toBe(workspaceCacheKey(selfBinding));
    const value = { ...manifest, binding: selfBinding, entries: [{ ...entry, category: "memory", ownerDid: agentDid }] };
    expect(() => workspaceManifest(value, orgSelf)).toThrow("context mismatch");
  });
});

describe("access observation contract (not a grant resolver)", () => {
  for (const binding of [selfBinding, personalBinding, orgBinding, memberBinding]) {
    const mode = binding.workspaceOwnerDid === agentDid ? "self" : "principal";
    const observation = { binding, mode, status: "active", operations: ["read", "write", "history"] };
    describe(binding.workspaceOwnerDid, () => {
      it.each(["read", "write", "history"])("accepts independently observed %s only for the exact binding", requested => {
        expect(() => validateWorkspaceAccessObservation(binding, observation, requested)).not.toThrow();
      });
      it.each([
        null, undefined, {}, { ...observation, status: "denied" }, { ...observation, status: "revoked" },
        { ...observation, status: "expired" }, { ...observation, status: undefined },
        { ...observation, mode: mode === "self" ? "principal" : "self" },
        { ...observation, binding: { ...binding, agentDid: unrelatedDid } },
        { ...observation, binding: { ...binding, workspaceId: "other" } },
        { ...observation, binding: { ...binding, workspaceOwnerDid: unrelatedDid } },
        { ...observation, operations: [] }, { ...observation, operations: null },
        { ...observation, operations: "read" }, { ...observation, operations: ["admin", "read"] },
        { ...observation, token: "fake" },
      ])("refuses missing, denied, revoked or mismatched observation %j", value => {
        expect(() => validateWorkspaceAccessObservation(binding, value, "read")).toThrow();
      });
      it.each(["write", "history"])("does not upgrade a read grant to %s", requested => {
        expect(() => validateWorkspaceAccessObservation(binding, { ...observation, operations: ["read"] }, requested))
          .toThrow("not granted");
      });
      it.each(["write", "history"])("does not upgrade %s to read", granted => {
        expect(() => validateWorkspaceAccessObservation(binding, { ...observation, operations: [granted] }, "read"))
          .toThrow("not granted");
      });
      it.each(["admin", "", null])("rejects unknown operation %j", requested => {
        expect(() => validateWorkspaceAccessObservation(binding, observation, requested)).toThrow("Invalid workspace operation");
      });
      it("does not retain a previous active observation after revocation", () => {
        validateWorkspaceAccessObservation(binding, observation, "read");
        expect(() => validateWorkspaceAccessObservation(binding, { ...observation, status: "revoked" }, "read")).toThrow();
      });
    });
  }
  it("does not treat org access as access to member-private files or vice versa", () => {
    for (const [expected, observed] of [[orgBinding, memberBinding], [memberBinding, orgBinding]]) {
      expect(() => validateWorkspaceAccessObservation(expected, {
        binding: observed, mode: "principal", status: "active", operations: ["read", "write", "history"],
      }, "read")).toThrow("context mismatch");
    }
  });
});
