import { availability } from "./catalog.ts";

const CONFIRM = "Run /login or /cpa key to confirm the connection.";

export const connectionText = {
  // Asked by OMP, which adds a colon or a field below.
  addressPrompt: (current: string) => `CLIProxyAPI address (press Enter for ${current})`,
  keyPrompt: (address: string) => `API key for ${address}`,
  visibleKeyPrompt: (address: string) =>
    `API key for ${address} (visible as you type; use /login inside OMP to hide it)`,
  /** The address has a line of its own, because OMP leaves out Markdown characters in the first one. */
  keyChoice: (address: string) => `Which API key should be sent to this address?\n${address}`,
  newKey: "Enter a new key",
  keepKey: "Keep the current key",
  checking: (address: string) => `Checking ${address}...`,

  cancelled: "Cancelled. Nothing was changed.",
  sameAddress: "This address is already set. Nothing was changed.",

  // Rejected input
  addressForm: "Enter a full address that starts with http:// or https://, such as http://127.0.0.1:8317.",
  addressCredentials: "Enter the address without a user name or password.",
  addressQuery: 'Enter the address without "?" or "#" and anything after them.',
  keyEmpty: "No API key was entered. Nothing was changed.",
  keyCharacters:
    "The API key contains a space, a line break or another character that a key cannot have. Copy the key again without them.",
  keyCommand: 'OMP would run an API key that starts with "!" as a command. Use another key.',
  keyPlaceholder: 'OMP treats "N/A" as no API key. Use another key.',
  keyVariable:
    "This API key is also the name of an environment variable, and OMP would send the value of the variable. Rename the variable, or use another key.",

  // Saving
  changedMeanwhile: "The connection or its settings changed while this one was being checked. Try again.",
  notSaved: (reason: string) => `The connection could not be saved. The previous one is unchanged. ${reason}`,
  notRestored: (reason: string, undoReason: string) =>
    `The connection could not be changed, and the previous settings could not be put back. CLIProxyAPI is stopped, so nothing is sent. To reconnect, run /login and enter the address and the API key again.\nCause: ${reason}\nCause of the failed undo: ${undoReason}`,
  connected: (address: string, models: number, blocked?: number) =>
    models === 0 && !blocked
      ? `Connected to ${address}, but it offers no models.`
      : `Connected to ${address}. ${availability(models, blocked)}`,
  connectedWithoutModels: (address: string, reason: string) =>
    `Connected to ${address}, but the model list was not updated. Run /cpa refresh. ${reason}`,

  // Checks before use. Inference shows these too, and OMP decides from the wording whether to retry. So they
  // name no address (a port can look like a status code) and avoid words like "timeout" or "unauthorized".
  notConnected: "CLIProxyAPI is not connected. Run /login and choose CLIProxyAPI.",
  unconfirmed: `The saved key is not confirmed for the current CLIProxyAPI address, so nothing was sent. ${CONFIRM}`,
  runtimeKey:
    "CLIProxyAPI cannot use a key from --api-key. Restart OMP without that option, then run /login if needed.",
  savedKeyVariable:
    "The saved API key is also the name of an environment variable, and OMP would send the value of the variable, so nothing was sent. Rename the variable and restart OMP, or run /login with another key.",
  changedDuringRequest:
    "The CLIProxyAPI connection changed during this request, so nothing more was sent. Send the message again.",
  otherAddress: "A request to an address outside the CLIProxyAPI connection was stopped.",

  // Status
  address: (address: string) => `Address: ${address}`,
  stateConnected: "CLIProxyAPI is connected.",
  stateUnconfirmed: `CLIProxyAPI is stopped because the saved key is not confirmed for this address. ${CONFIRM}`,
};
