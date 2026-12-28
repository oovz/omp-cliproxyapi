import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingCall, Reply } from "../bench/upstream.ts";
import { writePlugin } from "./fixtures.ts";
import type { OmpProfile } from "./profile.ts";

/** OMP keeps up to eight simultaneous subagents on its main thread. The ninth goes to a worker thread. */
export const FIRST_WORKER_AT = 9;

export interface SubagentTeamOptions {
  /** Subagents that are guaranteed to run at the same moment. */
  count: number;
  /** Tools they may use. */
  tools: string[];
  /** Model they use, as `provider/model`. By default that of the main session. */
  model?: string;
  /** Reasoning level they ask for. OMP never goes above that of the main session. */
  thinking?: string;
  /** Level that each of them changes to with its first tool call, within its own session. */
  thenThinking?: string;
  /** Let the main model go on at once. OMP tells it later, in a turn of its own, how each subagent ended. */
  background?: boolean;
}

/** Where one subagent session ran, as reported by an extension instance inside that session. */
export interface SubagentPlacement {
  name: string;
  /** Equals `options.sessionId` in the provider hooks. */
  sessionId: string;
  thread: "main" | "worker";
}

interface Sighting {
  agent: string;
  sessionId: string;
  mainThread: boolean;
}

let teams = 0;

/**
 * Several subagents of one session that run at the same time.
 *
 * Install the team, let the mock upstream answer through `reply`, and send `prompt` as the user. The main
 * model then starts all subagents in one tool call, which ends when the last one is finished, unless they run
 * in the background. No subagent asks before all of them exist, or gets an answer before all have asked, so
 * they really are simultaneous.
 *
 * Provider hooks always run on the main thread, so a hook cannot tell where a subagent lives. `placements`
 * asks the subagent sessions themselves.
 */
export class SubagentTeam {
  readonly prompt: string;
  readonly names: string[];
  /** Resolves when every subagent waits for its first answer. */
  readonly started: Promise<void>;
  readonly #agent: string;
  readonly #sightings: string;
  readonly #start = Promise.withResolvers<void>();
  readonly #turns = new Map<string, number>();
  #requested = false;

  private constructor(root: string, { count }: SubagentTeamOptions) {
    teams += 1;
    this.#agent = `team${teams}`;
    this.names = Array.from({ length: count }, (_, index) => `${this.#agent}-${index + 1}`);
    this.prompt = `Start ${this.#agent} now.`;
    this.#sightings = join(root, `${this.#agent}.jsonl`);
    this.started = this.#start.promise;
  }

  /** Call before starting the OMP session that will use the team. */
  static async install(omp: OmpProfile, options: SubagentTeamOptions): Promise<SubagentTeam> {
    const team = new SubagentTeam(omp.root, options);
    const agent = team.#agent;
    await omp.writeAgentFile(
      `agents/${agent}.md`,
      [
        "---",
        `name: ${agent}`,
        "description: Test subagent",
        `tools: ${options.tools.join(", ")}`,
        ...(options.model ? [`model: ${options.model}`] : []),
        ...(options.thinking ? [`thinking-level: ${options.thinking}`] : []),
        // The tool call then waits for the subagents, so one user turn covers the whole team.
        ...(options.background ? [] : ["blocking: true"]),
        "---",
        "Follow the assignment.",
        "",
      ].join("\n"),
    );
    const plugin = join(omp.root, `${agent}-witness`);
    await mkdir(plugin);
    // OMP imports the file again in every worker thread, so this runs on the thread of the session.
    await writePlugin(
      plugin,
      `${agent}-witness`,
      `import { appendFileSync, readFileSync } from "node:fs";
      const sightings = ${JSON.stringify(team.#sightings)};
      const level = ${JSON.stringify(options.thenThinking ?? null)};
      export default (pi) => {
        const isMember = (ctx) => ctx.agent.name === ${JSON.stringify(agent)};
        pi.on("session_start", async (_event, ctx) => {
          if (!isMember(ctx)) return;
          appendFileSync(sightings, JSON.stringify({
            agent: ctx.agent.id,
            sessionId: ctx.sessionManager.getSessionId(),
            mainThread: Bun.isMainThread,
          }) + "\\n");
          // OMP waits for this before the first request. A subagent that is refused at once would otherwise
          // be gone before the last one starts, and then none of them needs a worker thread.
          while (readFileSync(sightings, "utf8").split("\\n").length <= ${options.count}) await Bun.sleep(20);
        });
        // OMP waits for this before it runs the tool, so the next request already has the new level.
        if (level) pi.on("tool_call", (_event, ctx) => {
          if (isMember(ctx)) pi.setThinkingLevel(level);
        });
      };`,
    );
    await omp.install({ kind: "directory", path: plugin });
    return team;
  }

  /**
   * Answer an upstream request if it belongs to this team, otherwise return undefined. `subagent` decides
   * what a subagent gets for its first, second, ... request (`turn` starts at 1).
   */
  reply(call: IncomingCall, subagent: (name: string, turn: number) => Reply): Reply | undefined {
    if (JSON.stringify(call.body).includes(this.prompt)) {
      if (this.#requested) return undefined;
      this.#requested = true;
      return { tools: [{ name: "task", arguments: this.#tasks() }] };
    }
    const name = subagentOf(call.body);
    if (!name || !this.names.includes(name)) return undefined;
    const turn = (this.#turns.get(name) ?? 0) + 1;
    this.#turns.set(name, turn);
    if (this.#turns.size === this.names.length) this.#start.resolve();
    const reply = subagent(name, turn);
    if (turn > 1) return reply;
    const { delay } = reply;
    return {
      ...reply,
      delay: this.started.then(() => (typeof delay === "number" ? Bun.sleep(delay) : delay)),
    };
  }

  /** One entry for each subagent, in the order of `names`. Fails if a subagent never started. */
  async placements(): Promise<SubagentPlacement[]> {
    const sightings: Sighting[] = (await readFile(this.#sightings, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return this.names.map((name) => {
      const seen = sightings.filter(({ agent }) => agent === name);
      const [sighting] = seen;
      if (!sighting || seen.length > 1) throw new Error(`Subagent ${name} started ${seen.length} times`);
      return { name, sessionId: sighting.sessionId, thread: sighting.mainThread ? "main" : "worker" };
    });
  }

  #tasks(): Record<string, unknown> {
    return {
      context: "Test run",
      tasks: this.names.map((name) => ({
        name,
        agent: this.#agent,
        task: assignment(name),
        solutionSpace: "Follow the instructions.",
      })),
    };
  }
}

const assignment = (name: string) => `Assignment for ${name}.`;

/**
 * Name of the subagent that sent a request with this body, undefined for the main session. On a WebSocket
 * only the first message shows it, because later ones contain only what is new.
 */
export function subagentOf(body: unknown): string | undefined {
  const text = JSON.stringify(body) ?? "";
  // The main session has all assignments in its history.
  if (/Start team\d+ now\./.test(text)) return undefined;
  return /Assignment for (team\d+-\d+)\./.exec(text)?.[1];
}
