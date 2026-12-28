import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedDownload, releaseCacheDir } from "../drivers/download.ts";

/** Release archives by version, with the digests GitHub publishes for them. */
const RELEASES = {
  "8.1.38": {
    "win32-x64": ["windows_amd64.zip", "0567b44f3f78d4b64ffbe5cd764a1a4af10e99065fedbb9f1ac5c29a3bc312a3"],
    "darwin-arm64": [
      "darwin_aarch64.tar.gz",
      "7e32e3f66417e062242dff91dce29736133507a3f31e3767e582f4e0044da5fa",
    ],
    "linux-x64": ["linux_amd64.tar.gz", "ed473af2e2a0e6f5cc36316dc7c4a8bde63883672d45c4aa46053c8006bb993a"],
  },
  "7.1.3": {
    "win32-x64": ["windows_amd64.zip", "69f006f0505965de9d9f629a76cf1467886a31d5161b967e4b7978f9022473da"],
    "darwin-arm64": [
      "darwin_aarch64.tar.gz",
      "a38dd26560e692514b6c5f369941c373d0fb2aef29bde39d0727af29d316611a",
    ],
    "linux-x64": ["linux_amd64.tar.gz", "fd5ca9add3f3cdd57c2f6cac8bc34faf692136dbcbb4b2c9340da2cfc78888f2"],
  },
} as const satisfies Record<string, Record<string, readonly [suffix: string, sha256: string]>>;

export type CpaVersion = keyof typeof RELEASES;

/** The version a bench starts by default. */
export const CPA_VERSION: CpaVersion = "8.1.38";

export function releaseAsset(version: CpaVersion, platform: string, arch: string) {
  const assets: Record<string, readonly [string, string]> = RELEASES[version];
  const asset = assets[`${platform}-${arch}`];
  if (!asset) throw new Error(`No CLIProxyAPI ${version} release is pinned for ${platform}-${arch}`);
  const name = `CLIProxyAPI_${version}_${asset[0]}`;
  return {
    name,
    url: `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${version}/${name}`,
    sha256: asset[1],
  };
}

async function run(command: string, args: string[]): Promise<void> {
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) throw new Error(`${command} exited with ${code}: ${errors.trim()}`);
}

/** Path of the released program, unpacked once per machine from the verified archive. */
export async function cpaBinary(version: CpaVersion): Promise<string> {
  const { name, url, sha256 } = releaseAsset(version, process.platform, process.arch);
  const archive = await pinnedDownload({ url, sha256, file: join("cliproxyapi", name) });
  const program = process.platform === "win32" ? "cli-proxy-api.exe" : "cli-proxy-api";
  const directory = join(releaseCacheDir(), "cliproxyapi", `${version}-${sha256.slice(0, 12)}`);
  if (existsSync(join(directory, program))) return join(directory, program);

  // Unpack next to the target and rename, so that parallel runs never see a half-written program.
  const staging = await mkdtemp(`${directory}.`);
  try {
    // The tar shipped with Windows reads zip files. The one from Git, often first in PATH, does not.
    const tar =
      process.platform === "win32" ? join(process.env.SystemRoot ?? "", "System32", "tar.exe") : "tar";
    await run(tar, ["-xf", archive, "-C", staging]);
    if (!existsSync(join(staging, program))) throw new Error(`${name} does not contain ${program}`);
    await rename(staging, directory).catch((error) => {
      if (!existsSync(join(directory, program))) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return join(directory, program);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Nothing listens here, so any request that would leave the machine fails at once. */
const UNUSABLE_PROXY = "http://127.0.0.1:9";

function childEnvironment(home: string): Record<string, string> {
  return {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    HTTP_PROXY: UNUSABLE_PROXY,
    HTTPS_PROXY: UNUSABLE_PROXY,
    ALL_PROXY: UNUSABLE_PROXY,
    NO_PROXY: "127.0.0.1,localhost",
  };
}

/** Programs and directories to clean up synchronously if the test process ends without disposal. */
const leftovers = new Map<ChildProcess, string>();
const signals = { SIGINT: 130, SIGTERM: 143 } as const;
const onSignal = (signal: keyof typeof signals) => process.exit(signals[signal]);

function cleanUpOnExit(): void {
  for (const child of leftovers.keys()) child.kill("SIGKILL");
  for (const directory of leftovers.values()) {
    // Windows keeps the files locked until the program is really gone. Nothing asynchronous runs here.
    for (let attempt = 0; attempt < 40 && existsSync(directory); attempt += 1) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
}

function track(child: ChildProcess, directory: string): void {
  if (leftovers.size === 0) {
    process.on("exit", cleanUpOnExit);
    for (const signal of Object.keys(signals)) process.on(signal, onSignal);
  }
  leftovers.set(child, directory);
}

function untrack(child: ChildProcess): void {
  leftovers.delete(child);
  if (leftovers.size > 0) return;
  process.off("exit", cleanUpOnExit);
  for (const signal of Object.keys(signals)) process.off(signal, onSignal);
}

export interface Cpa extends AsyncDisposable {
  version: CpaVersion;
  /** Service root address. */
  url: string;
  pid: number;
  /** Holds the configuration, credentials directory and logs. Removed on disposal. */
  directory: string;
}

export interface CpaOptions {
  version: CpaVersion;
  /** A client key from `config`, used to wait until every model is listed. */
  key: string;
  /** Model identifiers that must be listed before the program counts as started. */
  models: string[];
  /** Configuration without the listener and directories, which the launcher sets. */
  config: Record<string, unknown>;
}

const START_TIMEOUT = 30_000;

export async function startCpa({ version, key, models, config }: CpaOptions): Promise<Cpa> {
  const binary = await cpaBinary(version);
  const directory = await mkdtemp(join(tmpdir(), "cliproxyapi-bench-"));
  let child: ChildProcess | undefined;
  const dispose = async () => {
    if (child) {
      const running = child;
      if (running.exitCode === null && running.signalCode === null && running.pid !== undefined) {
        const exited = new Promise((resolve) => running.once("exit", resolve));
        running.kill("SIGKILL");
        await exited;
      }
      untrack(running);
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  try {
    const port = await freePort();
    const file = join(directory, "config.yaml");
    // JSON is valid YAML, so no YAML writer is needed.
    const settings = { ...config, host: "127.0.0.1", port, "auth-dir": join(directory, "auth") };
    await writeFile(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
    child = spawn(binary, ["-config", file, "-local-model"], {
      cwd: directory,
      env: childEnvironment(directory),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    track(child, directory);
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = error;
    });
    const log: string[] = [];
    for (const output of [child.stdout, child.stderr]) {
      output?.setEncoding("utf8").on("data", (chunk: string) => {
        // The launcher's own polling would push out the lines that explain a failed start.
        if (!chunk.includes('"/v1/models"')) log.push(chunk);
        if (log.length > 50) log.shift();
      });
    }

    const url = `http://127.0.0.1:${port}`;
    const deadline = performance.now() + START_TIMEOUT;
    for (;;) {
      if (failure || child.exitCode !== null) {
        throw new Error(`CLIProxyAPI ${version} ended during startup. ${failure ?? ""}\n${log.join("")}`);
      }
      const missing = await missingModels(url, key, models);
      if (missing.length === 0) break;
      if (performance.now() > deadline) {
        throw new Error(`CLIProxyAPI ${version} never listed ${missing.join(", ")}.\n${log.join("")}`);
      }
      await Bun.sleep(50);
    }
    return { version, url, pid: child.pid as number, directory, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Models are registered shortly after the listener opens, so an open port alone is not enough. */
async function missingModels(url: string, key: string, models: string[]): Promise<string[]> {
  try {
    const response = await fetch(`${url}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return models.length > 0 ? models : ["a catalog"];
    const { data } = (await response.json()) as { data: { id: string }[] };
    const listed = new Set(data.map((model) => model.id));
    return models.filter((model) => !listed.has(model));
  } catch {
    return models.length > 0 ? models : ["a catalog"];
  }
}
