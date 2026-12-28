import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CPA_VERSION } from "../bench/cpa.ts";
import { REPOSITORY } from "../drivers/candidate.ts";
import { OMP_VERSION, toolEnvironment } from "../drivers/index.ts";
import { type JournalEntry, judge, type Outcome, runEnvironment, SCENARIO_LIST } from "./plan.ts";

export interface RunOptions {
  ids: string[];
  /** Install this `npm pack` file instead of linking the checkout. */
  package?: string;
  /** Digest that the package must have. Otherwise nothing runs. */
  sha512?: string;
  /** Number of test files to run at the same time. */
  jobs?: number;
  /** Replaced only by the runner's own tests. */
  list?: string;
  directory?: string;
}

export interface Report {
  ok: boolean;
  platform: string;
  omp: string;
  /** Version of every scenario that does not ask for another one. */
  cliproxyapi: string;
  extension: { kind: "checkout" } | { kind: "package"; sha512: string };
  scenarios: Record<string, Outcome>;
}

/** Run the given scenarios in a separate `bun test` process and judge the result independently of its exit code. */
export async function runScenarios(options: RunOptions): Promise<Report> {
  const { ids, jobs = 1, list = SCENARIO_LIST } = options;
  const { directory = join(REPOSITORY, "test/scenarios") } = options;
  const file = options.package ? resolve(options.package) : undefined;
  const digest = file
    ? new Bun.CryptoHasher("sha512").update(await Bun.file(file).bytes()).digest("hex")
    : undefined;
  if (options.sha512 !== undefined && options.sha512.toLowerCase() !== digest)
    throw new Error(`The package has another SHA-512 digest than expected: ${digest}`);

  const scratch = await mkdtemp(join(tmpdir(), "omp-cpa-run-"));
  try {
    const journal = join(scratch, "journal.jsonl");
    await writeFile(journal, "");
    const parallel = jobs > 1 ? [`--parallel=${jobs}`] : [];
    // --no-orphans ends OMP and CLIProxyAPI too when this runner is interrupted.
    const child = Bun.spawn([process.execPath, "test", "--no-orphans", ...parallel, directory], {
      cwd: REPOSITORY,
      env: {
        ...toolEnvironment(),
        ...runEnvironment({ list, ids, journal }),
        ...(file ? { OMP_CLIPROXYAPI_PACKAGE: file } : {}),
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await child.exited;
    const entries: JournalEntry[] = (await readFile(journal, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const outcomes = judge(ids, entries);
    return {
      // The exit code also covers errors outside any scenario, such as a file that does not load.
      ok: exitCode === 0 && [...outcomes.values()].every((outcome) => outcome === "passed"),
      platform: `${process.platform}-${process.arch}`,
      omp: OMP_VERSION,
      cliproxyapi: CPA_VERSION,
      extension: digest ? { kind: "package", sha512: digest } : { kind: "checkout" },
      scenarios: Object.fromEntries(outcomes),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
