import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("published core resolves the real provider for an empty-store non-default agent", () => {
  expect(process.env.IMAJIN_OPENCLAW_ROOT).toBeTruthy();
  const output = execFileSync(process.execPath, [
    fileURLToPath(new URL("./provider-auth-probe.mjs", import.meta.url)),
  ], { encoding: "utf8", timeout: 90_000 });
  expect(output).toContain("main + artifact empty-store synthetic auth passed");
}, 100_000);
