import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const SCENARIO_LIST = resolve(import.meta.dir, "../scenarios.json");

export const PLATFORMS = ["windows", "macos", "linux"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface ScenarioDefinition {
  /** Scenarios shared by several protocols have one entry for each, such as `B4/chat`. */
  id: string;
  title: string;
  /** Where the scenario must pass before a release. */
  platforms: "all" | Platform;
  /** No test exists yet, so CI leaves it out. Adding the test fails until this mark is removed. */
  pending?: true;
}

/** What the runner tells the test process. */
export interface CurrentRun {
  list: string;
  ids: string[];
  /** File that receives one JSON line for each event. */
  journal: string;
}

export interface JournalEntry {
  id: string;
  case: string;
  event: "registered" | "passed";
}

export type Outcome = "passed" | "failed" | "missing";

const RUN_VARIABLE = "OMP_CLIPROXYAPI_RUN";

export function loadScenarios(list: string = SCENARIO_LIST): ScenarioDefinition[] {
  return JSON.parse(readFileSync(list, "utf8"));
}

/** Undefined when a test file is run directly with `bun test`. Then every scenario in it runs. */
export function currentRun(): CurrentRun | undefined {
  const value = process.env[RUN_VARIABLE];
  return value ? JSON.parse(value) : undefined;
}

export function runEnvironment(run: CurrentRun): Record<string, string> {
  return { [RUN_VARIABLE]: JSON.stringify(run) };
}

/** Turn requested IDs into list entries. `B4` stands for all of `B4/...`. Unknown IDs are an error. */
export function select(scenarios: ScenarioDefinition[], requested: string[]): string[] {
  const selected = new Set<string>();
  for (const id of requested) {
    const matches = scenarios.filter((entry) => entry.id === id || entry.id.startsWith(`${id}/`));
    if (matches.length === 0) throw new Error(`Scenario ${id} is not in the scenario list`);
    for (const match of matches) selected.add(match.id);
  }
  if (selected.size === 0) throw new Error("No scenarios were requested");
  return [...selected];
}

/** Everything that must pass on a platform before a release. */
export function requiredOn(scenarios: ScenarioDefinition[], platform: Platform): string[] {
  return scenarios
    .filter(({ platforms }) => platforms === "all" || platforms === platform)
    .map(({ id }) => id);
}

/** Scenarios of all platforms, divided into those CI runs and those that nobody has written yet. */
export function ciPlan(scenarios: ScenarioDefinition[]): { ids: string[]; pending: string[] } {
  const common = scenarios.filter(({ platforms }) => platforms === "all");
  return {
    ids: common.filter(({ pending }) => !pending).map(({ id }) => id),
    pending: common.filter(({ pending }) => pending).map(({ id }) => id),
  };
}

/** An ID passes only if it has at least one case and every one of its cases reported success. */
export function judge(ids: string[], journal: JournalEntry[]): Map<string, Outcome> {
  const outcomes = new Map<string, Outcome>();
  for (const id of ids) {
    const entries = journal.filter((entry) => entry.id === id);
    const registered = entries.filter(({ event }) => event === "registered").length;
    const passed = entries.filter(({ event }) => event === "passed").length;
    outcomes.set(id, registered === 0 ? "missing" : passed === registered ? "passed" : "failed");
  }
  return outcomes;
}
