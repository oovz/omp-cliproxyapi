import { WEBSOCKET_SETTING } from "./host.ts";
import { routingText } from "./routing.ts";

const NO_ROW = "unknown, because no matching model in a usable list can be confirmed";

const count = (models: number) => (models === 1 ? "1 model" : `${models} models`);
const localTime = (time: Date) => time.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const statusText = {
  line: (label: string, state: string) => `${label}: ${state}`,
  otherProvider: "does not apply, because the current model is not from CLIProxyAPI",

  modelList: {
    label: "Model list",
    list: (models: number, fetchedAt: Date, isForOtherRouting: boolean) =>
      `${count(models)}, fetched ${localTime(fetchedAt)}${
        isForOtherRouting ? ". It was made for the other routing setting. Run /cpa refresh" : ""
      }`,
    none: "none. Run /cpa refresh",
    notConnected: "not available without a connection",
    lastRefresh: "Last refresh",
    failed: (reason: string) => `failed. ${reason}`,
    using: (protocol: string) => `Using ${protocol}`,
    count,
  },
  routing: {
    label: routingText.name,
    on: "on",
    off: "off",
    unknown: "unknown, because the settings cannot be read",
  },
  protocol: {
    label: "Protocol of the current model",
    byDefault: (name: string) => `${name}, the default`,
    byOwner: (name: string, owners: readonly string[]) =>
      `${name}, because of the model owner (${owners.join(" or ")})`,
    noList: "unknown, and nothing is sent without a model list",
    gone: "none, because the model list no longer contains the model. Choose another one with /model",
    changed:
      'unclear, because the model list names another protocol, so nothing is sent. Choose the model again with /model. If "modelOverrides" in the OMP model settings contains "api", remove it',
  },

  realModel: {
    label: "Model asked at the current thinking level",
    uncertain: "unknown, because OMP can switch models when it uses external thinking",
    state: (id: string) => `${id}. OMP shows it and its counterpart as one model`,
  },

  limits: {
    /** Stands for all of them if the current model is not ours. */
    label: "Limits and input types",
    window: "Context window",
    output: "Output limit",
    input: "Input types",
    levels: "Thinking levels",
    unknown: "unknown",
    tokens: (count: number) => `${count.toLocaleString("en-US")} tokens`,
    notSent: (limit: string) => `${limit}, only for OMP itself. Requests name no limit`,
    noLevels: "none to choose from",
    differs: (announced: string) => `. CLIProxyAPI announces ${announced}`,
  },

  transport: {
    label: "Transport",
    websocket:
      "WebSocket is allowed. If OMP cannot open one, it can go back to SSE, which is not visible here",
    sse: (reasons: string[]) => `SSE, because ${reasons.join(", and ")}`,
    notAnnounced: "CLIProxyAPI does not announce WebSockets for this model",
    modelOff: '"modelOverrides" in the OMP model settings turns WebSockets off for this model',
    settingOff: `${WEBSOCKET_SETTING} is off in OMP. To turn it on, open /settings and choose Providers. It also affects other providers`,
    noSetting: "SSE or WebSocket, because the OMP setting could not be read",
    noRow: NO_ROW,
    otherProtocol: "SSE, because only the OpenAI Responses protocol can use WebSockets",
  },
  instructions: {
    label: "Developer instructions",
    developer: "on, system instructions are sent as developer messages",
    field: 'off, system instructions are sent in the "instructions" field',
    otherProtocol: "do not apply to the protocol of this model",
  },
  effortUpdates: {
    label: "Thinking level updates",
    on: "on, OMP can send a new level as an update within the conversation to keep the prompt cache usable. CLIProxyAPI can still turn it into an ordinary level, which is not visible here",
    noCache: "off, because the prompt cache is disabled",
    unknown: "unknown, because the prompt cache setting could not be read",
    off: 'off, because CLIProxyAPI does not announce them for this model or "modelOverrides" in the OMP model settings turns them off. Every request names its level instead',
    noLevels: "do not apply, because the model has no thinking levels",
    otherProtocol: "do not apply to the protocol of this model",
  },
  grammarTools: {
    label: "Native grammar tools",
    on: "on, OMP tools with a grammar are sent in their native format",
    off: "off, CLIProxyAPI does not announce them for this model, so all tools are sent as functions",
    unknown: NO_ROW,
    otherProtocol: "do not apply to the protocol of this model",
  },
  cache: {
    label: "Prompt cache",
    on: "on",
    off: "off, as chosen in the OMP settings",
    unknown: "unknown, the OMP setting could not be read",
  },
};
