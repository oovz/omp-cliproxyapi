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
export function realIds({ id, requestModelId, thinking }: Offered): string[] {
  const routes = Object.values(thinking?.effortRouting ?? {});
  return routes.length > 0 ? routes : [requestModelId ?? id];
}

/**
 * Whether OMP offers exactly the models of the snapshot, with the same protocols. OMP keeps a list of its own
 * with its own cache, so the two can differ, and then models are missing or refused when they are used.
 * Differences that the user's settings make on purpose do not count, because no refresh can remove them.
 */
export function hostListMatches(registry: Pick<ModelRegistry, "getProviderModels">, rows: SnapshotRows) {
  const offered = new Map<string, string>();
  for (const model of registry.getProviderModels(PROVIDER_ID)) {
    for (const id of realIds(model)) {
      const row = Object.hasOwn(rows, id) ? rows[id] : undefined;
      if (!row || (row.api !== model.api && !overrides("api", [model.id, id]))) return false;
      offered.set(id, row.api);
    }
  }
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
  return overrides("thinking", [base, id]);
}
