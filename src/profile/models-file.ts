import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { Refusal } from "../refusal.ts";
import { profileText } from "../text/profile.ts";

type Fields = Record<string, unknown>;

/** OMP reads the first of these that exists and ignores the others. */
const FILES = ["models.yml", "models.yaml", "models.json"];
/** Changes models but not where requests and keys go, so it works together with the extension. */
const ALLOWED = "modelOverrides";

/**
 * Explain why the user's own model file rules out the extension, or return undefined.
 * OMP sends the saved key to the address of a provider defined there, and the extension cannot stop it.
 */
export function providerConflict(): string | undefined {
  try {
    const { path, entry } = readEntry() ?? { entry: {} };
    return path && Object.keys(entry).some((field) => field !== ALLOWED)
      ? profileText.providerDefined(path)
      : undefined;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}

/**
 * Whether the user's `modelOverrides` replace this field of one of these models. As in OMP, the keys are
 * case-sensitive and `*` also stands for slashes.
 */
export function overrides(field: "api" | "thinking", ids: readonly string[]): boolean {
  return Object.entries((readEntry()?.entry[ALLOWED] ?? {}) as Record<string, Fields | undefined>).some(
    ([key, override]) => {
      if (override?.[field] === undefined) return false;
      const pattern = new RegExp(`^${key.split("*").map(RegExp.escape).join(".*")}$`, "s");
      return ids.some((id) => pattern.test(id));
    },
  );
}

/** What the file that OMP reads says about this provider. Throws a Refusal if it cannot be read. */
function readEntry(): { path: string; entry: Fields } | undefined {
  for (const name of FILES) {
    const path = join(getAgentDir(), name);
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Refusal(profileText.unreadableModels(path, String(error)));
    }
    const json = name.endsWith(".json");
    let file: unknown;
    try {
      file = json ? Bun.JSONC.parse(content) : Bun.YAML.parse(content);
    } catch {
      // The message of the parser is left out, because it can quote the file and so show a key.
      throw new Refusal(profileText.unreadableModels(path, json ? profileText.notJson : profileText.notYaml));
    }
    const section = (value: unknown, name: string): Fields => {
      // An empty section is written as nothing at all in YAML.
      if (value === undefined || value === null) return {};
      if (typeof value === "object" && !Array.isArray(value)) return value as Fields;
      throw new Refusal(profileText.unreadableModels(path, `${name} is not a set of fields`));
    };
    const { providers } = section(file, "the file");
    const entry = section(section(providers, '"providers"')[PROVIDER_ID], `"providers.${PROVIDER_ID}"`);
    return { path, entry };
  }
  return undefined;
}
