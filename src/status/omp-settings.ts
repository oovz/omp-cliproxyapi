import { type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";

/**
 * The settings of this session, and OMP's definitions to read them with. Neither is part of what OMP promises
 * to extensions, so call and use this inside a `try`: if something moves, only one line of the status is lost.
 */
export async function ompSettings({ cwd }: ExtensionContext) {
  const [{ findScopedSettings }, definitions] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/config/settings"),
    import("@oh-my-pi/pi-coding-agent/session/settings"),
  ]);
  const settings = findScopedSettings(cwd, getAgentDir());
  if (!settings) throw new Error("OMP has no settings for this session");
  return { settings, definitions };
}
