import { createVerifyDeps, runVerify, type VerifyDeps } from "./verify.js";

export function addVerifyCommand(imajin: any, deps: () => VerifyDeps = createVerifyDeps): void {
  imajin.command("verify").description("Post-deploy box checks; exit 0 only when all checks pass")
    .option("--json", "Print machine-readable check results")
    .option("--agent <id>", "Exact local agent map entry", "main")
    .option("--expect <sha|version>", "Required expected loaded commit SHA or vX.Y.Z package version")
    .option("--service <unit>", "User systemd gateway service", "openclaw-gateway.service")
    .action(async (options: any) => {
      const report = await runVerify(options, deps());
      // The host redirects plugin console output to stderr; stdout is the deploy contract.
      process.stdout.write((options.json ? JSON.stringify(report, null, 2)
        : report.checks.map((check) => {
          const loadedVersion = check.evidence?.loadedVersion;
          const loadedCommit = check.evidence?.loadedCommit;
          const sha = typeof loadedCommit === "string" ? loadedCommit.slice(0, 7) : "unknown sha";
          const version = check.name === "plugin" && typeof loadedVersion === "string"
            ? ` [v${loadedVersion}; ${sha}]` : "";
          return [`${check.status} ${check.id}. ${check.name}: ${check.reason}${version}`,
            ...(check.warnings ?? []).map((warning) => `WARN ${warning}`)].join("\n");
        }).join("\n")) + "\n");
      process.exitCode = report.ok ? 0 : 1;
    });
}
