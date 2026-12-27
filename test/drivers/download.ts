import { mkdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Pinned release downloads shared by every checkout on this machine.
 * Nothing here belongs to a test run, so tests must never delete it.
 */
export function releaseCacheDir(): string {
  const override = process.env.OMP_CLIPROXYAPI_TEST_CACHE;
  if (override) return override;
  const base =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? tmpdir())
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Caches")
        : (process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"));
  return join(base, "omp-cliproxyapi-test");
}

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

export interface PinnedDownload {
  url: string;
  /** Lowercase hex digest published with the release. */
  sha256: string;
  /** Path below the cache directory, unique per version and platform. */
  file: string;
}

/**
 * Return the cached file, downloading it once. The digest is checked on every call,
 * so a damaged or replaced file is never used.
 */
export async function pinnedDownload({ url, sha256, file }: PinnedDownload): Promise<string> {
  const target = join(releaseCacheDir(), file);
  if ((await Bun.file(target).exists()) && (await sha256File(target)) === sha256) return target;

  await mkdir(join(target, ".."), { recursive: true });
  // Several checkouts can start at once: each downloads to its own name and renames into place.
  const partial = `${target}.${process.pid}.${Date.now()}.partial`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Download failed with ${response.status}: ${url}`);
    await Bun.write(partial, response);
    const actual = await sha256File(partial);
    if (actual !== sha256) throw new Error(`Digest mismatch for ${url}: expected ${sha256}, got ${actual}`);
    try {
      await rename(partial, target);
    } catch (error) {
      // Windows refuses to replace a file that another run is executing. That copy is fine if it verifies.
      if (!(await Bun.file(target).exists()) || (await sha256File(target)) !== sha256) throw error;
    }
  } finally {
    await rm(partial, { force: true });
  }
  return target;
}
