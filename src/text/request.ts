import { WEBSOCKET_SETTING } from "./host.ts";

// OMP decides from the wording of an error whether to repeat a request. So these name neither the model nor
// an address, which can look like a status code, and avoid words like "timeout" or "unauthorized".
export const requestText = {
  noModelList:
    "There is no CLIProxyAPI model list for the current connection, so nothing was sent. Run /cpa refresh, then try again.",
  /** The same after CLIProxyAPI rejected the key, because then a refresh does not help. */
  noModelListForKey:
    "CLIProxyAPI rejected the API key when the model list was refreshed, so nothing was sent. Run /cpa key to enter another one.",
  modelNotListed:
    "The current CLIProxyAPI model list does not contain this model, so nothing was sent. Run /cpa refresh, or choose another model with /model.",
  otherProtocol:
    'The current CLIProxyAPI model list gives this model another protocol, so nothing was sent. Run /cpa refresh, then choose the model again with /model. If "modelOverrides" in the OMP model settings contains "api", remove it.',
  modelReplaced:
    'The OMP model settings replace the ID of this model, so nothing was sent. Remove "model" from "extraBody" in "modelOverrides", then restart OMP.',

  unsafeModelId:
    'With Google Gemini the model ID is part of the request address. The ID of this model would change that address, so nothing was sent. Give the model another alias in CLIProxyAPI, without "?", "#", "%", a backslash, or a part that is only "." or "..".',

  unexpectedAddress:
    "OMP built the address of a Google Gemini request in a way that this version of omp-cliproxyapi does not know, so nothing was sent. Update omp-cliproxyapi, or run /cpa routing off.",

  noWebSearch:
    "omp-cliproxyapi cannot use the web search of this version of OMP, so nothing was sent to CLIProxyAPI. Look for an update of omp-cliproxyapi, or choose another search service in the OMP settings.",
  noImages:
    "omp-cliproxyapi does not support image generation, so nothing was sent. Choose an image model of another provider in OMP.",

  // Notices only. OMP shows the answer of CLIProxyAPI as the error.
  keyRejected: "CLIProxyAPI rejected the API key. Run /cpa key to enter another one.",
  // The answer to a handshake has no text, so it can also come from a proxy in front of CLIProxyAPI.
  handshakeKeyRejected:
    "The API key was rejected when OMP opened a WebSocket to CLIProxyAPI, so the message was not sent. Run /cpa key to enter another one.",
  handshakeDenied: `Access was refused when OMP opened a WebSocket to CLIProxyAPI (HTTP 403), so the message was not sent. Check the permissions of the key and any proxy in front of CLIProxyAPI. To use SSE for the next messages, turn off ${WEBSOCKET_SETTING} in the OMP settings. That also affects other providers.`,
  handshakeRedirected:
    "The CLIProxyAPI address redirects WebSockets to another address, so the message was not sent. Redirects are not followed, to protect the key. Run /cpa url with the final address.",
};
