import type { Subprocess } from "bun";

/** What npm, Bun and system tools need from the environment of the person who runs the tests. */
const TOOL_VARIABLES = [
  ...["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "ComSpec", "windir"],
  ...["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"],
  ...["TEMP", "TMP", "TMPDIR", "LANG", "CI", "OMP_CLIPROXYAPI_TEST_CACHE"],
];

/** Environment for helper programs. Everything else stays behind, because it can hold real keys. */
export function toolEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of TOOL_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

const running = new Set<Subprocess>();

// A cancelled test run must not leave OMP processes behind.
process.on("exit", () => {
  for (const child of running) killTreeNow(child);
});

/** Track a child so that it cannot outlive the test process. */
export function track<T extends Subprocess>(child: T): T {
  running.add(child);
  void child.exited.finally(() => running.delete(child));
  return child;
}

function killTreeNow(child: Subprocess): void {
  if (process.platform === "win32") {
    // Windows does not end children with their parent. /T walks the tree below this one process ID.
    Bun.spawnSync(
      [`${process.env.SystemRoot}\\System32\\taskkill.exe`, "/PID", String(child.pid), "/T", "/F"],
      { env: toolEnvironment() },
    );
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Kill a child started by the tests, with everything it started, and wait until it is gone. */
export async function killTree(child: Subprocess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) killTreeNow(child);
  await child.exited;
}

/** Reject with `describe()` if `promise` has not settled after `ms`. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, describe: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(describe())), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
