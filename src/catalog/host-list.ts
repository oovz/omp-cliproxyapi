import { collapseVariantId, stripThinkingVariantSuffix } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { replacesThinking } from "../profile/models-file.ts";
import type { SnapshotRows } from "./snapshot.ts";

type ModelRegistry = ExtensionContext["modelRegistry"];

/**
 * Whether OMP offers exactly the models of the snapshot, with the same protocols. OMP keeps a list of its own
 * with its own cache, so the two can differ, and then models are missing or refused when they are used.
 */
export function hostListMatches(registry: Pick<ModelRegistry, "getProviderModels">, rows: SnapshotRows) {
  const offered = new Map<string, string>();
  for (const { id, api, requestModelId, thinking } of registry.getProviderModels(PROVIDER_ID)) {
    // OMP shows pairs such as `x` and `x-thinking` as one model that picks the real one by reasoning level.
    const real = Object.values(thinking?.effortRouting ?? {});
    for (const each of real.length > 0 ? real : [requestModelId ?? id]) offered.set(each, api);
  }
  for (const [id, api] of offered) if (rows[id]?.api !== api) return false;
  return Object.keys(rows).every((id) => offered.has(id) || isHiddenByOverride(id, rows, offered));
}

/**
 * OMP forgets which real models a pair stands for when the user's settings replace its `thinking`. The second
 * model is then missing from every list, and no refresh can bring it back.
 */
function isHiddenByOverride(id: string, rows: SnapshotRows, offered: ReadonlyMap<string, string>): boolean {
  const { logicalId, thinkingVariant } = collapseVariantId(PROVIDER_ID, id);
  const base = thinkingVariant ? logicalId : stripThinkingVariantSuffix(id);
  if (base === undefined || offered.get(base) !== rows[id]?.api) return false;
  return replacesThinking([base, id]);
}
