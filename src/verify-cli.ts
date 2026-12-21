import { createVerifyDeps, runVerify } from "./verify.js";

export function addVerifyCommand(imajin: any): void {
  imajin.command("verify").description("Post-deploy box checks; exit 0 only when all checks pass")
    .option("--json", "Print machine-readable check results")
    .option("--agent <id>", "Exact local agent map entry", "main")
    .option("--expect <sha|version>", "Required expected loaded commit SHA or vX.Y.Z package version")
    .option("--service <unit>", "User systemd gateway service", "openclaw-gateway.service")
    .action(async (options: any) => {
      const report = await runVerify(options, createVerifyDeps());
      // The host redirects plugin console output to stderr; stdout is the deploy contract.
      process.stdout.write((options.json ? JSON.stringify(report, null, 2)
        : report.checks.map((check) => {
          const version = check.name === "plugin" && check.evidence?.loadedVersion
            ? ` [v${check.evidence.loadedVersion}; ${String(check.evidence.loadedCommit ?? "unknown sha").slice(0, 7)}]` : "";
          return `${check.status} ${check.id}. ${check.name}: ${check.reason}${version}`;
        }).join("\n")) + "\n");
      process.exitCode = report.ok ? 0 : 1;
    });
}
