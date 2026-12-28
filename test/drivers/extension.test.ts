import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Candidate, pack } from "./candidate.ts";
import { copyExtension, temporaryDirectory } from "./fixtures.ts";
import { OmpProfile } from "./profile.ts";

// The extension inside the released OMP binary, installed the way users and developers install it.
const TIMEOUT = 120_000;

/** Everything OMP logged about extensions that failed to load. */
async function loadFailures(omp: OmpProfile): Promise<string[]> {
  const directory = join(omp.home, ".omp", "logs");
  const lines: string[] = [];
  for (const name of await readdir(directory).catch(() => [])) {
    lines.push(...(await readFile(join(directory, name), "utf8")).split("\n"));
  }
  return lines.filter((line) => /Failed to (load|bind) extension/.test(line));
}

async function commandNames(omp: OmpProfile): Promise<string[]> {
  await using rpc = await omp.rpc();
  const { commands } = await rpc.request<{ commands: { name: string }[] }>({
    type: "get_available_commands",
  });
  return commands.map(({ name }) => name);
}

test(
  "a linked checkout loads, loads again and disappears after uninstalling",
  async () => {
    await using omp = await OmpProfile.create();
    for (const _start of [1, 2]) {
      await using tui = await omp.tui();
      await tui.submit("/cpa");
      await tui.waitFor("CLIProxyAPI is not connected.");
      // Installing over a running session is what a developer does all day.
      await omp.install();
    }
    expect(await loadFailures(omp)).toEqual([]);

    await omp.addOtherModel();
    expect(await commandNames(omp)).toContain("cpa");
    await omp.uninstall();
    expect(await commandNames(omp)).not.toContain("cpa");
  },
  TIMEOUT,
);

test(
  "a packed file installs without a second OMP, and reload keeps one working command",
  async () => {
    await using scratch = await temporaryDirectory();
    const file = await pack(
      await copyExtension(join(scratch.path, "source"), {}),
      join(scratch.path, "packed"),
    );
    await using omp = await OmpProfile.create({ extension: { kind: "package", path: file } });

    const installed = await readdir(join(omp.home, ".omp", "plugins", "node_modules"));
    expect(installed.filter((name) => !name.startsWith("."))).toEqual(["omp-cliproxyapi"]);

    await using tui = await omp.tui();
    await tui.submit("/reload");
    // OMP discards what is typed while the command runs.
    await tui.waitFor("restart omp to apply their changes");
    await tui.submit("/cpa");
    await tui.waitFor("CLIProxyAPI is not connected.");
    expect(await loadFailures(omp)).toEqual([]);
  },
  TIMEOUT,
);

// Both ways of installing resolve host packages differently on disk: a checkout has a development copy of
// OMP in its node_modules, an installed package has none.
test.each(["directory", "package"] as const)(
  "modules reached by the dynamic import use the running host's packages (%s)",
  async (kind) => {
    await using scratch = await temporaryDirectory();
    const source = await copyExtension(join(scratch.path, "source"), {
      "src/extension.ts": `
        import { discoverAuthStorage, getAgentDir } from "@oh-my-pi/pi-coding-agent";
        import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
        import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
        import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
        export const requiredMethods = ["registerCommand"];
        export function register(pi) {
          pi.registerCommand("cpa", { handler: async (_args, ctx) => {
            const same = pi.pi.discoverAuthStorage === discoverAuthStorage;
            const functions = [streamOpenAIResponses, transportFetch, withFileLock].map((f) => typeof f).join();
            ctx.ui.notify("same=" + same + " functions=" + functions + " dir=" + getAgentDir(), "info");
          } });
        }`,
    });
    if (kind === "directory") {
      // A decoy that would win if OMP looked beside the extension first.
      await Bun.write(
        join(source, "node_modules/@oh-my-pi/pi-coding-agent/package.json"),
        JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version: "0.0.0", main: "index.js" }),
      );
      await Bun.write(
        join(source, "node_modules/@oh-my-pi/pi-coding-agent/index.js"),
        `export const VERSION = "0.0.0"; export const discoverAuthStorage = 1; export const getAgentDir = () => "decoy";`,
      );
    }
    const extension: Candidate =
      kind === "directory"
        ? { kind, path: source }
        : { kind, path: await pack(source, join(scratch.path, "packed")) };
    await using omp = await OmpProfile.create({ extension });
    await omp.addOtherModel();
    await using rpc = await omp.rpc();
    const { frames } = await rpc.prompt("/cpa");

    const message = frames.find((frame) => frame.method === "notify")?.message;
    expect(message).toBe(`same=true functions=function,function,function dir=${omp.agentDir}`);
  },
  TIMEOUT,
);

test(
  "a host without a needed export gets an explanation from /cpa instead of a load failure",
  async () => {
    await using scratch = await temporaryDirectory();
    const broken = await copyExtension(join(scratch.path, "source"), {
      "src/extension.ts": `
        import { removedInALaterVersion } from "@oh-my-pi/pi-ai/providers/register-builtins";
        export const requiredMethods = [];
        export const register = () => removedInALaterVersion();`,
    });
    await using omp = await OmpProfile.create({ extension: { kind: "directory", path: broken } });

    await using tui = await omp.tui();
    await tui.waitFor("does not support OMP 19.8.14");
    await tui.submit("/cpa");
    await tui.waitFor(/Error: This version of omp-cliproxyapi does not support OMP 19\.8\.14/);
    expect(tui.history()).toContain("removedInALaterVersion");

    await omp.addOtherModel();
    const headless = await omp.print("/cpa");
    expect(headless.stderr).toContain("does not support OMP 19.8.14");
    expect(await loadFailures(omp)).toEqual([]);

    const doctor = await omp.run(["plugin", "doctor", "--load-extensions"]);
    expect(doctor.stdout).toContain("0 errors");
  },
  TIMEOUT,
);
