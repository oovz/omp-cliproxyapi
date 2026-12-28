import { test } from "bun:test";
import { appendFileSync } from "node:fs";
import { OmpProfile, type ProfileOptions, withTimeout } from "../drivers/index.ts";
import { currentRun, type JournalEntry, loadScenarios } from "./plan.ts";

const DEFAULT_TIMEOUT_MS = 180_000;
/** Time for cleaning up after a scenario that ran out of time. */
const CLEANUP_MS = 60_000;

export interface Scenario {
  /** Keep something until the scenario ends, then dispose of it, also after a failure or timeout. */
  use<T extends AsyncDisposable>(resource: T | Promise<T>): Promise<T>;
  /** Create an isolated OMP profile with the extension under test installed. */
  omp(options?: ProfileOptions): Promise<OmpProfile>;
}

type Run = (s: Scenario) => Promise<void>;

/**
 * Define the test of a scenario in `test/scenarios.json`. An ID may have several cases, each with its own
 * name, and passes only if all of them pass.
 *
 * There is deliberately no way to skip a case: the runner fails when a requested case did not pass.
 */
export function scenario(id: string, run: Run, options?: { timeout?: number }): void;
export function scenario(id: string, caseName: string, run: Run, options?: { timeout?: number }): void;
export function scenario(
  id: string,
  ...rest: [Run, { timeout?: number }?] | [string, Run, { timeout?: number }?]
): void {
  const [caseName, run, options] =
    typeof rest[0] === "string" ? [rest[0], rest[1] as Run, rest[2]] : ["", rest[0], rest[1]];
  const { timeout = DEFAULT_TIMEOUT_MS } = (options ?? {}) as { timeout?: number };

  const current = currentRun();
  const definition = loadScenarios(current?.list).find((entry) => entry.id === id);
  if (!definition) throw new Error(`Scenario ${id} is not in the scenario list`);
  if (definition.pending)
    throw new Error(`Scenario ${id} has a test. Remove "pending" from the scenario list`);
  if (current && !current.ids.includes(id)) return;

  const record = (event: JournalEntry["event"]) => {
    if (current) appendFileSync(current.journal, `${JSON.stringify({ id, case: caseName, event })}\n`);
  };
  record("registered");
  test(
    `${id} ${caseName || definition.title}`,
    async () => {
      await runCase(run, timeout);
      record("passed");
    },
    timeout + CLEANUP_MS,
  );
}

async function runCase(run: Run, timeout: number): Promise<void> {
  await using resources = new AsyncDisposableStack();
  const context: Scenario = {
    use(resource) {
      const pending = Promise.resolve(resource);
      // Registered before it exists, so that something still starting at a timeout is disposed of too.
      resources.defer(async () => {
        const started = await pending.catch(() => undefined);
        await started?.[Symbol.asyncDispose]();
      });
      return pending;
    },
    omp: (options) => context.use(OmpProfile.create(options)),
  };
  await withTimeout(run(context), timeout, () => `The scenario did not finish within ${timeout} ms`);
}
