import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPOSITORY } from "./candidate.ts";

/** A temporary directory that is deleted at the end of the test. */
export async function temporaryDirectory(): Promise<{ path: string } & AsyncDisposable> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "omp-cpa-fixture-")));
  return {
    path,
    [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  };
}

/** Write an OMP plugin whose only module is `source`. */
export async function writePlugin(directory: string, name: string, source: string): Promise<string> {
  await writeFiles(directory, {
    "package.json": JSON.stringify({
      name,
      version: "0.0.1",
      type: "module",
      omp: { extensions: ["./index.ts"] },
    }),
    "index.ts": source,
  });
  return directory;
}

/** Copy this extension as it would be published, replacing or adding some files. */
export async function copyExtension(directory: string, changes: Record<string, string>): Promise<string> {
  for (const name of ["package.json", "LICENSE", "src"]) {
    await cp(join(REPOSITORY, name), join(directory, name), { recursive: true });
  }
  await writeFiles(directory, changes);
  return directory;
}

async function writeFiles(directory: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}
