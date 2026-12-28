import { statusText } from "../text/status.ts";
import { ompSettings } from "./omp-settings.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown } = statusText.cache;

export const cacheStatus = optimization(label, async (_model, ctx) => {
  try {
    const [{ settings, definitions }, { resolveCacheRetention }] = await Promise.all([
      ompSettings(ctx),
      import("@oh-my-pi/pi-ai"),
    ]);
    const retention = resolveCacheRetention(definitions.configuredCacheRetention(settings));
    return retention === "none" ? off : on;
  } catch {
    return unknown;
  }
});
