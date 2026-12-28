import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { AcpConnection } from "./acp.ts";
import { type Candidate, candidate, EXTENSION_NAME, installArguments } from "./candidate.ts";
import { releaseCacheDir } from "./download.ts";
import { ompExecutable } from "./omp-release.ts";
import { killTree, track, withTimeout } from "./process.ts";
import { RpcSession } from "./rpc.ts";
import { DEFAULT_TIMEOUT_MS, TerminalSession } from "./terminal.ts";
import { TuiSession } from "./tui.ts";

/** Nothing listens here, so a request that tries to leave this machine fails at once. */
const UNUSABLE_PROXY = "http://127.0.0.1:9";

/** Settings that keep OMP's own start-up work and animation out of the scenarios. */
const QUIET_SETTINGS = {
  "startup.setupWizard": false,
  "startup.checkUpdate": false,
  "startup.changelogMode": "hidden",
  "marketplace.autoUpdate": "off",
  "composer.predictions": false,
  "spelling.typoDetection": false,
  "spelling.autocomplete": "off",
};

export interface ProfileOptions {
  /** OMP settings by dotted name, written to `config.yml` before the first start. */
  settings?: Record<string, unknown>;
  /** Environment additions. `undefined` removes a default. */
  env?: Record<string, string | undefined>;
  /** What to install. The default is the extension under test. `false` starts without it. */
  extension?: Candidate | false;
}

export interface LaunchOptions {
  /** More command line arguments. */
  args?: string[];
  env?: Record<string, string | undefined>;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * One isolated OMP user: a private home, project directory and environment. Every way of running OMP
 * starts here, and several sessions of one profile may run at the same time.
 */
export class OmpProfile implements AsyncDisposable {
  /** Temporary directory that holds everything below. Removed on disposal. */
  readonly root: string;
  readonly #executable: string;
  readonly #env: Record<string, string>;
  readonly #sessions: AsyncDisposable[] = [];

  private constructor(root: string, executable: string, env: Record<string, string>) {
    this.root = root;
    this.#executable = executable;
    this.#env = env;
  }

  static async create(options: ProfileOptions = {}): Promise<OmpProfile> {
    // Unix socket paths are limited to about 100 characters, and the usual macOS location uses up half of that.
    const base = await realpath(process.platform === "win32" ? tmpdir() : "/tmp");
    const root = await mkdtemp(join(base, "omp-cpa-"));
    const profile = new OmpProfile(
      root,
      await ompExecutable(),
      merge(isolatedEnvironment(root), options.env),
    );
    try {
      await profile.#prepare({ ...QUIET_SETTINGS, ...options.settings });
      if (options.extension !== false) await profile.install(options.extension);
    } catch (error) {
      await profile[Symbol.asyncDispose]();
      throw error;
    }
    return profile;
  }

  get home(): string {
    return join(this.root, "home");
  }

  /** OMP's agent directory: settings, credentials and the extension's own files. */
  get agentDir(): string {
    return join(this.home, ".omp", "agent");
  }

  /** The working directory of every session. It is an empty Git repository. */
  get projectDir(): string {
    return join(this.root, "project");
  }

  /** Install with OMP's own plugin commands. */
  async install(what: Candidate = candidate()): Promise<void> {
    const { exitCode, stdout, stderr } = await this.run(installArguments(what), { timeout: 60_000 });
    if (exitCode !== 0) throw new Error(`Installing the extension failed:\n${stdout}${stderr}`);
  }

  async uninstall(): Promise<void> {
    const { exitCode, stdout, stderr } = await this.run(["plugin", "uninstall", EXTENSION_NAME]);
    if (exitCode !== 0) throw new Error(`Uninstalling the extension failed:\n${stdout}${stderr}`);
  }

  /** Start the interactive interface and wait until it accepts input. */
  async tui({
    args = [],
    env,
    cols,
    rows,
  }: LaunchOptions & { cols?: number; rows?: number } = {}): Promise<TuiSession> {
    const session = this.#own(
      new TuiSession([this.#executable, ...args], { ...this.#place(env), cols, rows }),
    );
    return session.ready();
  }

  /** Start `omp login <provider>` in a terminal, where it asks its questions line by line. */
  login(provider: string, { args = [], env }: LaunchOptions = {}): TerminalSession {
    return this.#own(new TerminalSession([this.#executable, "login", provider, ...args], this.#place(env)));
  }

  /** Start an RPC session. `ui: false` starts it headless, where extensions have no interface at all. */
  async rpc({ args = [], env, ui = true }: LaunchOptions & { ui?: boolean } = {}): Promise<RpcSession> {
    const command = [this.#executable, "--mode", "rpc", ...(ui ? [] : ["--no-ui"]), ...args];
    const session = this.#own(new RpcSession(command, this.#place(env)));
    await session.waitFor((frame) => frame.type === "ready", { timeout: 60_000 });
    return session;
  }

  /** Start OMP as an editor does. */
  acp({ args = [], env }: LaunchOptions = {}): AcpConnection {
    return this.#own(new AcpConnection([this.#executable, "acp", ...args], this.#place(env)));
  }

  /** Run one prompt in print mode, as `omp -p` does for scripts. */
  print(prompt: string, { args = [], env }: LaunchOptions = {}): Promise<RunResult> {
    return this.run(["-p", ...args, prompt], { env, timeout: 60_000 });
  }

  /** Run any other `omp` command to its end, without a terminal. */
  async run(
    args: string[],
    { env, timeout = DEFAULT_TIMEOUT_MS }: Pick<LaunchOptions, "env"> & { timeout?: number } = {},
  ): Promise<RunResult> {
    const child = track(
      Bun.spawn([this.#executable, ...args], {
        ...this.#place(env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      }),
    );
    try {
      const output = Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const [exitCode, stdout, stderr] = await withTimeout(
        output,
        timeout,
        () => `omp ${args.join(" ")} did not finish within ${timeout} ms`,
      );
      return { exitCode, stdout, stderr };
    } finally {
      await killTree(child);
    }
  }

  /**
   * Define a model of another provider in `models.yml` and return its selector for `--model`.
   * Print and RPC mode end at once when no model is available, so a profile without a CLIProxyAPI
   * login needs one. Without `baseUrl` the model exists but every request to it fails.
   */
  async addOtherModel({ baseUrl = UNUSABLE_PROXY }: { baseUrl?: string } = {}): Promise<string> {
    // Without `reasoning`, OMP sends several requests of its own to find out what the model can do.
    const models = [{ id: "model", reasoning: false }];
    const provider = { baseUrl, api: "openai-completions", apiKey: "other-provider-key", models };

    await this.writeAgentFile("models.yml", JSON.stringify({ providers: { other: provider } }, null, 2));
    return "other/model";
  }

  /** Read a file of the agent directory. `undefined` if it does not exist. */
  async readAgentFile(name: string): Promise<string | undefined> {
    const file = Bun.file(join(this.agentDir, name));
    return (await file.exists()) ? file.text() : undefined;
  }

  async writeAgentFile(name: string, content: string): Promise<void> {
    const path = join(this.agentDir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  /** Delete OMP's cached model lists, so that the next start asks every provider again. */
  async forgetModels(): Promise<void> {
    for (const suffix of ["", "-wal", "-shm"]) {
      await removeWhenReleased(join(this.agentDir, `models.db${suffix}`));
    }
  }

  /** Paths, relative to the profile, of all files that contain `text`. Shows where a key ended up. */
  async filesContaining(text: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(this.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      if ((await readFile(path)).includes(text)) found.push(relative(this.root, path).replaceAll("\\", "/"));
    }
    return found.sort();
  }

  /** Stop every session of this profile and delete its files. */
  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.all(this.#sessions.map((session) => session[Symbol.asyncDispose]()));
    await removeWhenReleased(this.root);
  }

  async #prepare(settings: Record<string, unknown>): Promise<void> {
    const git = join(this.projectDir, ".git");
    for (const directory of [
      join(this.home, "AppData", "Roaming"),
      join(this.home, "AppData", "Local"),
      join(this.root, "tmp"),
      join(git, "objects"),
      join(git, "refs"),
    ]) {
      await mkdir(directory, { recursive: true });
    }
    // OMP looks for project files in every parent directory up to the repository root. Without a repository
    // here it would continue into the real home directory of the person who runs the tests.
    await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
    // JSON is valid YAML.
    await this.writeAgentFile("config.yml", JSON.stringify(nest(settings), null, 2));
  }

  #place(env?: Record<string, string | undefined>): { cwd: string; env: Record<string, string> } {
    return { cwd: this.projectDir, env: merge(this.#env, env) };
  }

  #own<T extends AsyncDisposable>(session: T): T {
    this.#sessions.push(session);
    return session;
  }
}

/**
 * Delete a file or directory of a profile. OMP's background service ends shortly after the last session,
 * and on Windows its open files block the deletion until then.
 */
async function removeWhenReleased(path: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (true) {
    try {
      return await rm(path, { recursive: true, force: true });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

/**
 * The complete environment of an OMP process. It is written out in full and never copied from the
 * test process, whose environment can hold real keys and point at a real OMP profile.
 */
function isolatedEnvironment(root: string): Record<string, string> {
  const home = join(root, "home");
  const temp = join(root, "tmp");
  return {
    ...(process.platform === "win32" ? windowsEnvironment(home, temp) : posixEnvironment(home, temp)),
    // The key that encrypts stored logins belongs to the operating system user and is shared by all of
    // that user's profiles, so the tests must not reach it. The first line stores logins as plain text.
    // OMP's store for pasted secrets ignores that line, but the second one closes the key to all of OMP.
    OMP_AUTH_ENCRYPT: "false",
    BUN_ENV: "test",
    // Shared between profiles: OMP would otherwise unpack its native library into each new home.
    PI_NATIVES_DIR: join(releaseCacheDir(), "natives"),
    // OMP's background service otherwise stays for up to 15 seconds after the last session.
    OMP_DAEMON_IDLE_GRACE_MS: "250",
    OMP_DAEMON_RESUME_LEASE_GRACE_MS: "250",
    HTTP_PROXY: UNUSABLE_PROXY,
    HTTPS_PROXY: UNUSABLE_PROXY,
    NO_PROXY: "127.0.0.1,localhost",
    // On a cloud machine, OMP otherwise offers the models of its account and asks the machine for keys.
    AWS_EC2_METADATA_DISABLED: "true",
    // A generated title is one more model request, which would disturb every request count.
    PI_NO_TITLE: "1",
    PI_NOTIFICATIONS: "off",
    PI_MOTION: "none",
    PI_TUI_NATIVE: "0",
    PI_PY: "0",
    TERM: "xterm-256color",
  };
}

function windowsEnvironment(home: string, temp: string): Record<string, string> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return {
    SystemRoot: systemRoot,
    windir: systemRoot,
    SystemDrive: systemRoot.slice(0, 2),
    ComSpec: `${systemRoot}\\System32\\cmd.exe`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: `${systemRoot}\\System32;${systemRoot}`,
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
  };
}

function posixEnvironment(home: string, temp: string): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    TMPDIR: temp,
    SHELL: "/bin/sh",
    LANG: "C.UTF-8",
  };
}

function merge(
  base: Record<string, string>,
  changes: Record<string, string | undefined> = {},
): Record<string, string> {
  const merged = { ...base, ...changes };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** `{ "a.b": 1 }` becomes `{ a: { b: 1 } }`. */
function nest(settings: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(settings)) {
    const path = name.split(".");
    const last = path.pop() ?? name;
    let target = result;
    for (const part of path) {
      target[part] ??= {};
      target = target[part] as Record<string, unknown>;
    }
    target[last] = value;
  }
  return result;
}
