import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deltaText, json, readStream, send } from "./client.ts";
import { releaseAsset } from "./cpa.ts";
import { startBench } from "./index.ts";

test("each supported platform has its own release asset", () => {
  const name = (...target: Parameters<typeof releaseAsset>) => releaseAsset(...target).name;
  expect(name("8.1.38", "win32", "x64")).toBe("CLIProxyAPI_8.1.38_windows_amd64.zip");
  expect(name("8.1.38", "darwin", "arm64")).toBe("CLIProxyAPI_8.1.38_darwin_aarch64.tar.gz");
  expect(name("7.1.3", "linux", "x64")).toBe("CLIProxyAPI_7.1.3_linux_amd64.tar.gz");
  expect(() => releaseAsset("8.1.38", "sunos", "x64")).toThrow("sunos-x64");
});

test("CLIProxyAPI 7.1.3 serves both channels and both catalogs", async () => {
  await using bench = await startBench({ version: "7.1.3" });
  const url = bench.proxy.url("team");
  for (const model of ["acme/coder", "acme/writer"]) {
    const response = await send(url, "/v1/responses", bench.keys.primary, {
      model,
      stream: true,
      input: "hi",
    });
    expect(deltaText((await readStream(response)).events)).toBe("OK");
  }
  const { models } = await json(send(url, "/v1/models?client_version=pi", bench.keys.primary));
  const coder = models.find((model: { slug: string }) => model.slug === "acme/coder");
  expect(coder).toMatchObject({ visibility: "list" });
  // This version does not know the newer capability flags. Clients must treat that as unsupported.
  expect(coder).not.toHaveProperty("supports_openai_grammar_tools");
}, 120_000);

/** Runs a script in its own process and temporary directory, and reports what it left behind. */
async function runScript(script: string, kill?: NodeJS.Signals) {
  const directory = await mkdtemp(join(tmpdir(), "bench-cleanup-"));
  try {
    const kept = ["SystemRoot", "LOCALAPPDATA", "HOME", "XDG_CACHE_HOME", "OMP_CLIPROXYAPI_TEST_CACHE"];
    const env = Object.fromEntries(
      kept.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
    );
    const child = spawn(process.execPath, ["-e", script], {
      cwd: import.meta.dir,
      env: { ...env, TEMP: directory, TMP: directory, TMPDIR: directory },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (kill) child.kill(kill);
    });
    // A leaked listener or program would keep the process alive, so the exit itself is part of the check.
    const code = await new Promise((resolve) => child.once("exit", resolve));
    const files = await readdir(directory);
    return {
      code,
      output: output.trim(),
      leftovers: files.filter((file) => file.startsWith("cliproxyapi-")),
    };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The system needs a moment to reap a killed program. */
async function expectStopped(pid: number) {
  expect(pid).toBeGreaterThan(0);
  for (let attempt = 0; attempt < 20 && isRunning(pid); attempt += 1) await Bun.sleep(100);
  expect(isRunning(pid)).toBe(false);
}

test("disposal stops everything and removes the directory", async () => {
  const bench = await startBench();
  const { pid, directory } = bench.cpa;
  const urls = [bench.cpa.url, bench.proxy.url("main"), bench.upstreams.codex.url, bench.upstreams.chat.url];
  expect(existsSync(directory)).toBe(true);
  // An unfinished request must not hold up disposal.
  bench.upstreams.codex.enqueue({ delay: new Promise(() => {}) });
  const unfinished = send(bench.proxy.url("main"), "/v1/responses", bench.keys.primary, {
    model: "acme/coder",
    stream: true,
    input: "hi",
  }).catch(() => "dropped" as const);
  while (bench.upstreams.codex.requests.length === 0) await Bun.sleep(10);

  await bench[Symbol.asyncDispose]();
  expect(await unfinished).toBe("dropped");
  await expectStopped(pid);
  expect(existsSync(directory)).toBe(false);
  for (const url of urls) await expect(fetch(url)).rejects.toThrow();
}, 120_000);

const START = `const { startBench } = await import("./index.ts");`;

test("a failed start leaves nothing behind", async () => {
  const result = await runScript(`${START}
    await startBench({ config: { "codex-api-key": "not a list" } }).catch((error) =>
      console.log(error.message.split("\\n")[0]));`);
  expect(result.output).toContain("ended during startup");
  expect(result).toMatchObject({ code: 0, leftovers: [] });
}, 120_000);

test("a process that exits without disposal still stops the program", async () => {
  const result = await runScript(`${START} console.log((await startBench()).cpa.pid); process.exit(3);`);
  expect(result).toMatchObject({ code: 3, leftovers: [] });
  await expectStopped(Number(result.output));
}, 120_000);

// Windows cannot deliver this signal to another process.
test.skipIf(process.platform === "win32")(
  "a terminated process still stops the program",
  async () => {
    const result = await runScript(`${START} console.log((await startBench()).cpa.pid);`, "SIGTERM");
    expect(result).toMatchObject({ code: 143, leftovers: [] });
    await expectStopped(Number(result.output));
  },
  120_000,
);
