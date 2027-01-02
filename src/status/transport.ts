import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, websocket, sse, notAnnounced, modelOff, settingOff, ...text } = statusText.transport;

/**
 * What the current model can use in the main session, and why not more. It says nothing about the connection
 * itself, because OMP does not tell whether it went back to SSE.
 */
export const transportStatus = optimization(label, ({ model, route, websockets: setting }) => {
  const row = route?.row;
  if (!row) return text.noRow;
  if (model.api !== "openai-responses") return text.otherProtocol;
  const reasons = [
    ...(row.websockets ? [] : [notAnnounced]),
    ...(model.preferWebsockets === false ? [modelOff] : []),
    ...(setting === false ? [settingOff] : []),
  ];
  if (reasons.length > 0) return sse(reasons);
  return setting === undefined ? text.noSetting : websocket;
});
