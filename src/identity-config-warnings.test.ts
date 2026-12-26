import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { identityConfigWarnings } from "./identity-config-warnings.js";

describe("duplicate top-level identity warning", () => {
  const fields = ["did", "keypairPath", "actAs"];
  it.each([1, 2, 3, 4, 5, 6, 7])("names only the fields set (mask %i)", (mask) => {
    const selected = fields.filter((_, index) => mask & (1 << index));
    const values = selected.map(() => randomUUID());
    const config = { agents: { main: {} }, ...Object.fromEntries(selected.map((field, index) => [field, values[index]])) };
    const warnings = identityConfigWarnings(config);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`fields: ${selected.join(", ")}; the agents map wins`);
    expect(values.some((value) => warnings[0].includes(value))).toBe(false);
    expect(fields.filter((field) => !selected.includes(field)).some((field) => warnings[0].includes(field))).toBe(false);
  });
  it.each([undefined, null, [], {}, { agents: {} }, { agents: { main: {} } },
    { did: "legacy", keypairPath: "/unused", actAs: "legacy" },
    ...[undefined, null, false, [], "invalid"].map((agents) => ({ agents, did: "legacy" })),
    { agents: {}, did: undefined, keypairPath: null },
    Object.assign(Object.create({ did: "inherited" }), { agents: {} }),
    Object.assign(Object.create({ agents: {} }), { did: "legacy" }),
  ])("does not warn without a map or set own identity fields (%#)", (config) => {
    expect(identityConfigWarnings(config)).toEqual([]);
  });
  it("warns without comparing identity values or requiring a main entry", () => {
    expect(identityConfigWarnings({ agents: { tenant: { did: "same" } }, did: "same" })).toHaveLength(1);
    expect(identityConfigWarnings({ agents: {}, keypairPath: "" })).toHaveLength(1);
  });
});
