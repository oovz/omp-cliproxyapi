import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { isMerged, realModelId } from "../protocols/merged-models.ts";
import { resolveRoute } from "../provider/route.ts";
import { cacheStatus } from "./cache.ts";
import { connectionStatus, inspectProfile, type Profile } from "./connection.ts";
import { effortUpdatesStatus } from "./effort-updates.ts";
import { grammarToolsStatus } from "./grammar-tools.ts";
import { hostStatus } from "./host.ts";
import { instructionsStatus } from "./instructions.ts";
import { limitsStatus } from "./limits.ts";
import { modelListStatus } from "./model-list.ts";
import { ompSettings } from "./omp-settings.ts";
import type { Current } from "./optimization.ts";
import { protocolStatus } from "./protocol.ts";
import { realModelStatus } from "./real-model.ts";
import { routingStatus } from "./routing.ts";
import { transportStatus } from "./transport.ts";

interface Status extends Profile {
  current?: Current;
}

export type StatusItem = (status: Status) => string[];

/** Every line describes the same key, snapshot, model and OMP settings. No network access. */
export async function inspectStatus(ctx: ExtensionCommandContext, level?: string): Promise<Status> {
  const { model } = ctx;
  if (model?.provider !== PROVIDER_ID) return inspectProfile(ctx);
  const [profile, preferences] = await Promise.all([inspectProfile(ctx), ompSettings(ctx)]);
  const id = realModelId(model, level);
  // External thinking forces reasoning off only when OMP actually includes the think tool. The
  // dispatch options settle that question; the selected level alone cannot.
  const uncertain = preferences.externalThinking && isMerged(model) && id !== realModelId(model, undefined);
  const route = uncertain ? undefined : resolveRoute(profile.snapshot, model, () => id);
  return { ...profile, current: { ...preferences, model, route } };
}

/** In the order in which they are shown. */
const ITEMS: readonly StatusItem[] = [
  connectionStatus,
  hostStatus,
  modelListStatus,
  routingStatus,
  protocolStatus,
  realModelStatus,
  transportStatus,
  // What OMP does with the current model
  limitsStatus,
  instructionsStatus,
  cacheStatus,
  effortUpdatesStatus,
  grammarToolsStatus,
];

export async function statusLines(ctx: ExtensionCommandContext, level?: string): Promise<string[]> {
  const status = await inspectStatus(ctx, level);
  return ITEMS.flatMap((item) => item(status));
}
