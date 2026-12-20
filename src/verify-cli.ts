import { createVerifyDeps, runVerify } from "./verify.js";

export function addVerifyCommand(imajin: any): void {
  imajin.command("verify").description("Post-deploy box checks; exit 0 only when all checks pass")
    .option("--json", "Print machine-readable check results")
    .option("--agent <id>", "Exact local agent map entry", "main")
    .option("--expect <sha|version>", "Required expected loaded commit SHA or package version")
    .option("--service <unit>", "User systemd gateway service", "openclaw-gateway.service")
    .action(async (options: any) => {
      const report = await runVerify(options, createVerifyDeps());
      console.log(options.json ? JSON.stringify(report, null, 2)
        : report.checks.map((check) => `${check.status} ${check.id}. ${check.name}: ${check.reason}`).join("\n"));
      process.exitCode = report.ok ? 0 : 1;
    });
}
