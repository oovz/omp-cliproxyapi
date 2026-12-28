import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown } = statusText.cache;

export const cacheStatus = optimization(label, async (_model, ctx) => {
  try {
    // Not part of what OMP promises to extensions. If it moves, only this line of the status is lost.
    const [{ findScopedSettings }, { configuredCacheRetention }, { resolveCacheRetention }] =
      await Promise.all([
        import("@oh-my-pi/pi-coding-agent/config/settings"),
        import("@oh-my-pi/pi-coding-agent/session/settings"),
        import("@oh-my-pi/pi-ai"),
      ]);
    const settings = findScopedSettings(ctx.cwd, getAgentDir());
    if (!settings) return unknown;
    return resolveCacheRetention(configuredCacheRetention(settings)) === "none" ? off : on;
  } catch {
    return unknown;
  }
});
