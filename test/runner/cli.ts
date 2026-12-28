import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadScenarios, PLATFORMS, type Platform, requiredOn, select } from "./plan.ts";
import { runScenarios } from "./run.ts";

const USAGE = `Usage:
  npm run scenario -- <id>...   Run these scenarios. "B4" runs all of its protocol parts.
  npm run scenario -- --all     Run every scenario that this platform needs before a release.

Options:
  --package <file>    Test a file made by "npm pack" instead of this checkout
  --sha512 <digest>   With --package: run nothing if the file has another digest
  --platform <name>   With --all: the scenarios that another platform needs (windows, macos, linux), or
                      only those that all of them need (all)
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
      package: { type: "string" },
      sha512: { type: "string" },
      platform: { type: "string" },
      jobs: { type: "string", default: "1" },
      report: { type: "string" },
    },
  });
  if (values.all === positionals.length > 0) throw new Error("Give either scenario IDs or --all");
  if (values.sha512 !== undefined && !values.package) throw new Error("--sha512 needs --package");
  const platform = PLATFORMS.find((name) => name === (values.platform ?? CURRENT[process.platform]));
  if (!platform) throw new Error(`Unknown platform ${values.platform ?? process.platform}`);
  const jobs = Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs needs a positive number");
  const scenarios = loadScenarios();
  const ids = values.all ? requiredOn(scenarios, platform) : select(scenarios, positionals);
  return { ids, jobs, package: values.package, sha512: values.sha512, report: values.report };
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
if (report.extension.kind === "package") console.log(`Package with SHA-512 ${report.extension.sha512}`);
const byPlatform = Map.groupBy(
  loadScenarios().filter(({ id }) => id in report.scenarios),
  ({ platforms }) => platforms,
);
for (const [platforms, scenarios] of byPlatform) {
  console.log(`\nNeeded on ${platforms === "all" ? "all platforms" : platforms}:`);
  for (const { id, title } of scenarios)
    console.log(`${report.scenarios[id]?.padEnd(8)} ${id.padEnd(13)} ${title}`);
}
if (!report.ok) console.log("\nThe run failed.");
if (command.report) await writeFile(command.report, `${JSON.stringify(report, null, 2)}\n`);
process.exit(report.ok ? 0 : 1);
