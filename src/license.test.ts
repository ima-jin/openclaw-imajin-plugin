import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readRootFile = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

describe("repository license (#175)", () => {
  it("ships the verbatim canonical Apache-2.0 license at the repository root", () => {
    // SHA-256 of https://www.apache.org/licenses/LICENSE-2.0.txt.
    expect(createHash("sha256").update(readRootFile("LICENSE")).digest("hex")).toBe(
      "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
    );
  });

  it("declares Apache-2.0 in both package.json and the root lockfile package", () => {
    expect(JSON.parse(readRootFile("package.json")).license).toBe("Apache-2.0");
    expect(JSON.parse(readRootFile("package-lock.json")).packages[""].license).toBe("Apache-2.0");
  });

  it("states the license in one README line linked to the root LICENSE", () => {
    expect(readRootFile("README.md").split("\n")).toContain("Licensed under [Apache-2.0](LICENSE).");
  });
});
