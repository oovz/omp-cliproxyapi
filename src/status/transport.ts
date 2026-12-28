import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { currentSnapshot } from "../catalog/snapshot.ts";
import { statusText } from "../text/status.ts";
import { ompSettings } from "./omp-settings.ts";
import { optimization } from "./optimization.ts";

const { label, websocket, sse, notAnnounced, modelOff, settingOff, ...text } = statusText.transport;

/**
 * What the current model can use in the main session, and why not more. It says nothing about the connection
 * itself, because OMP does not tell whether it went back to SSE.
 */
export const transportStatus = optimization(label, async (model, ctx, id) => {
  if (model.api !== "openai-responses") return text.otherProtocol;
  const { rows = {} } = currentSnapshot() ?? {};
  const row = Object.hasOwn(rows, id) ? rows[id] : undefined;
  if (!row) return text.noRow;
  const setting = await isSettingOn(ctx);
  const reasons = [
    ...(row.websockets ? [] : [notAnnounced]),
    ...(model.preferWebsockets === false ? [modelOff] : []),
    ...(setting === false ? [settingOff] : []),
  ];
  if (reasons.length > 0) return sse(reasons);
  return setting === undefined ? text.noSetting : websocket;
});

/** Undefined if OMP does not tell. */
async function isSettingOn(ctx: ExtensionContext): Promise<boolean | undefined> {
  try {
    const { settings, definitions } = await ompSettings(ctx);
    return definitions.cfgProvidersOpenaiResponsesWebsockets.get(settings);
  } catch {
    return undefined;
  }
}
