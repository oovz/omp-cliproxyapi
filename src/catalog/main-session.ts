import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Connection, requireConnection, routingMode } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { notify } from "../notices.ts";
import { processState } from "../process-state.ts";
import { readConfig } from "../profile/config.ts";
import { explain, Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { CurrentModel } from "./current-model.ts";
import { compareHostList } from "./host-list.ts";
import { lastFailure, quietly, type RefreshResult, repeatPublished } from "./refresh.ts";
import { currentSnapshot, readSnapshot } from "./snapshot.ts";

type ModelRegistry = ExtensionContext["modelRegistry"];

/** The current model of every main session in this process. */
const currentModels = processState("current-models", () => new Set<CurrentModel>());

/**
 * Keep the models of the main session usable. Subagents take over its list.
 * OMP announces every new list, whoever asked for it. Only refreshes before `session_start` have already
 * landed and are not announced again, so the start looks at the lists themselves, not at the state of OMP's
 * discovery.
 */
export function watchModels(pi: ExtensionAPI): void {
  let current: CurrentModel | undefined;
  let stop = () => {};

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    stop();
    const model = new CurrentModel(pi, ctx);
    const repair = repairList(ctx.modelRegistry);
    const unsubscribe = ctx.modelRegistry.onCatalogLanded(async () => {
      // OMP invokes listeners synchronously and does not catch asynchronous errors.
      try {
        if (await repair()) return;
      } catch (error) {
        notify(explain(error));
      }
      await model.update();
    });
    currentModels.add(model);
    current = model;
    // The registry outlives the session, for example when an editor opens several sessions in one process.
    stop = () => {
      unsubscribe();
      model.close();
      currentModels.delete(model);
    };

    const checked = checkAtStart(ctx).then(() => model.update());
    // The terminal accepts no input until this handler ends, and the service can take seconds to answer.
    // Everywhere else the first message is already waiting, and it needs the list.
    if (ctx.mode !== "tui") await checked;
  });
  pi.on("session_shutdown", () => stop());

  pi.on("agent_start", () => current?.replyStarted());
  // The `agent_end` of a request that failed comes only after the wait, right before the next attempt.
  pi.on("auto_retry_start", () => current?.replyContinues());
  pi.on("agent_end", async ({ willContinue, awaitingAsyncWork }) => {
    // OMP goes on by itself. That does not include waiting for background work, which can take hours: nothing
    // is running then, the user can send messages, and after a change of the protocol the old model is refused.
    if (willContinue && !awaitingAsyncWork) return current?.replyContinues();
    current?.replyEnded();
    await current?.catchUp();
  });
  // A reply that was running is given up without an `agent_end`.
  pi.on("session_switch", async ({ reason }) => {
    current?.replyEnded();
    // While OMP opens an older conversation, it is about to select the model of that one from the new list.
    if (reason !== "resume") await current?.catchUp();
  });
}

/**
 * Refresh the model list, wait until the current models of all main sessions fit it, and say how it went.
 * Everything that changes the connection or the routing ends with this. It shows no result itself, but the
 * user is told when the current model changed or is gone. Throws a Refusal, before any request, if there is no
 * usable connection.
 */
export async function refreshModels({
  modelRegistry,
}: Pick<ExtensionContext, "modelRegistry">): Promise<RefreshResult> {
  await savedConnection(modelRegistry);
  try {
    await quietly(() => modelRegistry.refreshDiscoverableProviders([PROVIDER_ID], "online"));
    // At once, because other refreshes of OMP change the same state.
    const result = landedModels(modelRegistry);
    // OMP announces the list too, but does not wait for what follows from it.
    await Promise.all([...currentModels].map((model) => model.update()));
    return result;
  } catch (error) {
    return { error };
  }
}

/** What to tell the user about a failed refresh. */
export function describeFailure({ modelRegistry }: Pick<ExtensionContext, "modelRegistry">, error: unknown) {
  return catalogText.refreshFailed(explain(error), remainingList(modelRegistry));
}

async function savedConnection({ authStorage }: ModelRegistry): Promise<Connection> {
  return requireConnection(await authStorage.keys.peek(PROVIDER_ID));
}

/**
 * The number of models after a refresh. Throws a Refusal unless it really succeeded. That a refresh has ended,
 * and even that a list has landed, says nothing: after a failure OMP lands the previous list once more.
 */
function landedModels(modelRegistry: ModelRegistry) {
  const { status, error } = modelRegistry.getProviderDiscoveryState(PROVIDER_ID) ?? {};
  if (status !== "ok" && status !== "empty") throw new Refusal(error ?? catalogText.notTakenOver);
  const snapshot = currentSnapshot();
  // The settings changed on the way, and OMP got the list that fitted them before.
  if (!snapshot || snapshot.mode !== routingMode(readConfig())) throw new Refusal(catalogText.superseded);
  const result = compareHostList(modelRegistry, snapshot.rows);
  if (!result) throw new Refusal(catalogText.notTakenOver);
  return result;
}

/**
 * After its start OMP reads all lists from its cache, but shows them only when the slowest provider has
 * answered. If a refresh ends in between, the old list replaces the new one and stays. So OMP is then given
 * the new one again. The result tells whether that was done, and OMP has announced a list again.
 */
function repairList(modelRegistry: ModelRegistry): () => Promise<boolean> {
  /** Time of the snapshot that this was tried for, so that it does not go on forever if it does not help. */
  let tried: string | undefined;
  return async () => {
    const snapshot = currentSnapshot();
    if (!snapshot || compareHostList(modelRegistry, snapshot.rows)) {
      tried = undefined;
      return false;
    }
    if (tried === snapshot.fetchedAt) return false;
    tried = snapshot.fetchedAt;
    // After /logout the list of OMP is empty on purpose.
    if (!(await modelRegistry.authStorage.keys.peek(PROVIDER_ID))) return false;
    return repeatPublished(() => modelRegistry.refreshDiscoverableProviders([PROVIDER_ID], "online"));
  };
}

/** What is left to work with after a failed refresh. */
function remainingList(modelRegistry: ModelRegistry): "whole" | "partial" | "none" {
  const snapshot = currentSnapshot();
  if (!snapshot) return "none";
  try {
    const result = compareHostList(modelRegistry, snapshot.rows);
    return result && !result.blocked ? "whole" : "partial";
  } catch (error) {
    if (error instanceof Refusal) return "partial";
    throw error;
  }
}

/** Never throws. Says why a saved key is not used, because OMP then only reports that there are no models. */
async function checkAtStart(ctx: ExtensionContext): Promise<void> {
  const { modelRegistry } = ctx;
  try {
    if (!(await modelRegistry.authStorage.keys.peek(PROVIDER_ID))) return;
    const connection = await savedConnection(modelRegistry);
    const snapshot = readSnapshot(connection.digest);
    if (snapshot?.mode === connection.mode && compareHostList(modelRegistry, snapshot.rows)) return;
    // Joins a refresh that OMP has already started for the same connection.
    const result = await refreshModels(ctx);
    // Only what went wrong with CLIProxyAPI. A list that OMP does not take over, for example because the user
    // turned the provider off, would otherwise be reported at every start.
    if ("error" in result && lastFailure(connection)) notify(describeFailure(ctx, result.error));
  } catch (error) {
    notify(explain(error));
  }
}
