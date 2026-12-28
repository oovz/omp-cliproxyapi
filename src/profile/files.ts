import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { withFileLock } from "@oh-my-pi/pi-utils";

/** Files of the current OMP profile. */
export const profileFile = {
  config: () => join(getAgentDir(), "omp-cliproxyapi.json"),
  snapshot: () => join(getAgentDir(), "omp-cliproxyapi-catalog.json"),
};

/**
 * Run `action` while no other session or process changes the files above. Not reentrant.
 * Gives up after 3 seconds: together with a catalog request this stays below OMP's limit for discovery.
 */
export function withProfileLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withFileLock(profileFile.config(), action, { retries: 30, retryDelayMs: 100, signal });
}

/** Replace a file at once, so that a reader sees the old or the new content, never a part. */
export async function replaceFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await renameOver(temporary, path);
  } catch (error) {
    // The first error is the one that matters.
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Windows refuses to replace a file in the moment in which another process reads it. */
async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;
      const busy = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code);
      if (!busy || attempt === 10) throw error;
      await Bun.sleep(20);
    }
  }
}
