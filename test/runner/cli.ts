import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ciPlan, loadScenarios, PLATFORMS, type Platform, requiredOn, select } from "./plan.ts";
import { runScenarios } from "./run.ts";

const USAGE = `Usage:
  npm run scenario -- <id>...   Run these scenarios. "B4" runs all of its protocol parts.
  npm run scenario -- --all     Run every scenario that this platform needs before a release.
  npm run scenario -- --ci      Run every scenario of all platforms that is written, and name the others.

Options:
  --package <file>    Test a file made by "npm pack" instead of this checkout
  --platform <name>   With --all: the scenarios needed on ${PLATFORMS.join(", ")}
  --jobs <count>      Run this many test files at the same time
  --report <file>     Write the results as JSON`;

const CURRENT: Partial<Record<NodeJS.Platform, Platform>> = {
  win32: "windows",
  darwin: "macos",
  linux: "linux",
};

function readCommand() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      ci: { type: "boolean", default: false },
      package: { type: "string" },
      platform: { type: "string" },
      jobs: { type: "string", default: "1" },
      report: { type: "string" },
    },
  });
  if ([values.all, values.ci, positionals.length > 0].filter(Boolean).length !== 1)
    throw new Error("Give either scenario IDs, --all or --ci");
  const platform = PLATFORMS.find((name) => name === (values.platform ?? CURRENT[process.platform]));
  if (!platform) throw new Error(`Unknown platform ${values.platform ?? process.platform}`);
  const jobs = Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs needs a positive number");
  const scenarios = loadScenarios();
  const common = { jobs, package: values.package, report: values.report };
  if (values.ci) return { ...common, ...ciPlan(scenarios) };
  return { ...common, ids: values.all ? requiredOn(scenarios, platform) : select(scenarios, positionals) };
}

let command: ReturnType<typeof readCommand>;
try {
  command = readCommand();
} catch (error) {
  console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`);
  process.exit(2);
}

const report = await runScenarios(command);
console.log(`\n${report.platform}, OMP ${report.omp}, CLIProxyAPI ${report.cliproxyapi}`);
for (const [id, outcome] of Object.entries(report.scenarios)) console.log(`${outcome.padEnd(8)} ${id}`);
for (const id of report.pending) console.log(`${"not run".padEnd(8)} ${id} (no test yet)`);
if (!report.ok) console.log("\nThe run failed.");
if (command.report) await writeFile(command.report, `${JSON.stringify(report, null, 2)}\n`);
process.exit(report.ok ? 0 : 1);
