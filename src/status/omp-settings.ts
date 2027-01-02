import { type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";

export interface Preferences {
  cache?: boolean;
  websockets?: boolean;
  externalThinking?: boolean;
}

/** These imports are host internals. Failure to read a setting leaves it unknown, never enabled by default. */
export async function ompSettings({ cwd }: ExtensionContext): Promise<Preferences> {
  const result: Preferences = {};
  try {
    const [{ findScopedSettings }, definitions] = await Promise.all([
      import("@oh-my-pi/pi-coding-agent/config/settings"),
      import("@oh-my-pi/pi-coding-agent/session/settings"),
    ]);
    const settings = findScopedSettings(cwd, getAgentDir());
    if (!settings) return result;
    result.websockets = definitions.cfgProvidersOpenaiResponsesWebsockets?.get(settings);
    result.externalThinking = definitions.cfgExternalThinking?.get(settings);
    const { resolveCacheRetention } = await import("@oh-my-pi/pi-ai");
    result.cache = resolveCacheRetention(definitions.configuredCacheRetention(settings)) !== "none";
  } catch {
    // The remaining items can still be shown on an untested host.
  }
  return result;
}
