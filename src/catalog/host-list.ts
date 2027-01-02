import { collapseVariantId, stripThinkingVariantSuffix } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { overrides } from "../profile/models-file.ts";
import type { SnapshotRows } from "./snapshot.ts";

type ModelRegistry = ExtensionContext["modelRegistry"];
type Offered = ReturnType<ModelRegistry["getProviderModels"]>[number];

/**
 * The models of CLIProxyAPI that one model of OMP stands for. OMP shows pairs such as `x` and `x-thinking` as
 * one model that picks the real one by reasoning level.
 */
function realIds({ id, requestModelId, thinking }: Offered): string[] {
  const routes = Object.values(thinking?.effortRouting ?? {});
  return routes.length > 0 ? routes : [requestModelId ?? id];
}

/**
 * Undefined means OMP has a different list. A protocol override is not repairable by refreshing, but
 * its models must not be counted as available. Count each real ID only once, even with several levels.
 */
export function compareHostList(registry: Pick<ModelRegistry, "getProviderModels">, rows: SnapshotRows) {
  const offered = new Map<string, string>();
  let blocked = 0;
  for (const model of registry.getProviderModels(PROVIDER_ID)) {
    for (const id of realIds(model)) {
      if (offered.has(id)) continue;
      const row = Object.hasOwn(rows, id) ? rows[id] : undefined;
      if (!row) return;
      if (row.api !== model.api) {
        if (!overrides("api", model.id, id)) return;
        blocked++;
      }
      offered.set(id, row.api);
    }
  }
  const ids = Object.keys(rows);
  if (!ids.every((id) => offered.has(id) || isHiddenByOverride(id, rows, offered))) return;
  return blocked ? { models: ids.length - blocked, blocked } : { models: ids.length };
}

/**
 * OMP forgets which real models a pair stands for when the user's settings replace its `thinking`. The second
 * model is then missing from every list, and no refresh can bring it back.
 */
function isHiddenByOverride(id: string, rows: SnapshotRows, offered: ReadonlyMap<string, string>): boolean {
  const { logicalId, thinkingVariant } = collapseVariantId(PROVIDER_ID, id);
  const base = thinkingVariant ? logicalId : stripThinkingVariantSuffix(id);
  if (base === undefined || offered.get(base) !== rows[id]?.api) return false;
  return overrides("thinking", base, id);
}
