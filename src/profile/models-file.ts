import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { profileText } from "../text/profile.ts";

/** OMP reads the first of these that exists and ignores the others. */
const FILES = ["models.yml", "models.yaml", "models.json"];
/** Changes models but not where requests and keys go, so it works together with the extension. */
const ALLOWED = "modelOverrides";

/**
 * Explain why the user's own model file rules out the extension, or return undefined.
 * OMP sends the saved key to the address of a provider defined there, and the extension cannot stop it.
 */
export function providerConflict(): string | undefined {
  for (const name of FILES) {
    const path = join(getAgentDir(), name);
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return profileText.unreadableModels(path, String(error));
    }
    const json = name.endsWith(".json");
    let file: unknown;
    try {
      file = json ? Bun.JSONC.parse(content) : Bun.YAML.parse(content);
    } catch {
      // The message of the parser is left out, because it can quote the file and so show a key.
      return profileText.unreadableModels(path, json ? profileText.notJson : profileText.notYaml);
    }
    try {
      const entry = section(section(file, "the file").providers, '"providers"')[PROVIDER_ID];
      const fields = Object.keys(section(entry, `"providers.${PROVIDER_ID}"`));
      return fields.some((field) => field !== ALLOWED) ? profileText.providerDefined(path) : undefined;
    } catch (error) {
      return profileText.unreadableModels(path, error instanceof Error ? error.message : String(error));
    }
  }
  return undefined;
}

/** An empty section is written as nothing at all in YAML. */
function section(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} is not a set of fields`);
  return value as Record<string, unknown>;
}
