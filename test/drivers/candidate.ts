import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { toolEnvironment } from "./process.ts";

export const EXTENSION_NAME = "omp-cliproxyapi";

/** Root of this checkout. */
export const REPOSITORY = resolve(import.meta.dir, "../..");

/** What a profile installs: a source directory to link, or a file made by `npm pack`. */
export type Candidate = { kind: "directory"; path: string } | { kind: "package"; path: string };

/** The package named by the runner's `--package` option, otherwise this checkout. */
export function candidate(): Candidate {
  const file = process.env.OMP_CLIPROXYAPI_PACKAGE;
  return file ? { kind: "package", path: resolve(file) } : { kind: "directory", path: REPOSITORY };
}

/** Arguments for `omp` that install a candidate. */
export function installArguments({ kind, path }: Candidate): string[] {
  if (kind === "directory") return ["plugin", "link", path];
  // `omp plugin install <file>` treats a path as a directory to link, and OMP rejects backslashes in
  // package specs. Naming the package and giving the file as its version reaches Bun's tarball install.
  return ["plugin", "install", `${EXTENSION_NAME}@file:${path.replaceAll("\\", "/")}`];
}

/** Run `npm pack` on a package directory and return the file it made. */
export async function pack(directory: string, destination: string): Promise<string> {
  await mkdir(destination, { recursive: true });
  const npm = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "npm"] : ["npm"];
  const child = Bun.spawn([...npm, "pack", "--json", "--pack-destination", destination], {
    cwd: directory,
    env: toolEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`npm pack failed: ${stderr}`);
  const files = await Array.fromAsync(new Bun.Glob("*.tgz").scan(destination));
  if (files.length !== 1 || !files[0]) throw new Error(`npm pack made ${files.length} files: ${stdout}`);
  return join(destination, files[0]);
}
