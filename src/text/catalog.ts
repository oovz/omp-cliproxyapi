const REMAINING = {
  whole: "The previous model list stays in use.",
  partial: "Until a refresh succeeds, models can be missing or refused.",
  none: "There is no model list now, so nothing is sent until a refresh succeeds.",
};

export const availability = (models: number, blocked = 0) => {
  const count = models === 1 ? "1 model is" : `${models} models are`;
  return (
    `${count} available.` +
    (blocked
      ? ` ${blocked} unavailable because "modelOverrides" changes the protocol. Remove "api" and restart OMP.`
      : "")
  );
};

export const catalogText = {
  keyRejected: () => "CLIProxyAPI rejected this API key. Check the key, then run /login or /cpa key.",
  redirected: (root: string, status: number) =>
    `${root} redirects to another address (HTTP ${status}). Redirects are not followed, to protect the key. Enter the final address.`,
  denied: (root: string, status: number) =>
    `${root} refused access to its model list (HTTP ${status}). Check the permissions of the key and any proxy in front of CLIProxyAPI.`,
  notFound: (root: string) => `There is no CLIProxyAPI at ${root} (HTTP 404). Check the address.`,
  failed: (root: string, status: number) =>
    `${root} could not provide its model list (HTTP ${status}). Check CLIProxyAPI, then try again.`,

  tooSlow: (root: string, seconds: number) =>
    `${root} did not answer within ${seconds} seconds. Check that CLIProxyAPI is running, then try again.`,
  unreachable: (root: string, detail: string) =>
    `Cannot reach ${root}. Check the address and that CLIProxyAPI is running. Details: ${detail}`,
  untrusted: (root: string, detail: string) =>
    `The certificate of ${root} is not trusted. Set NODE_EXTRA_CA_CERTS to the file of its certificate authority, then restart OMP. Details: ${detail}`,
  plainList: (root: string) =>
    `${root} returned a model list without details. Update CLIProxyAPI to 7.1.3 or later. If it is up to date, make sure that a proxy in front of it keeps "?client_version=pi".`,
  notCatalog: (root: string) => `${root} answered, but not with a CLIProxyAPI model list. Check the address.`,
  noOwners: (reason: string) =>
    `Routing by model owner is on, but the list of owners is not available. ${reason} If this keeps happening, run /cpa routing off, then try again. If that fails too because the current service is not available, run /logout first.`,

  superseded:
    "The connection or its settings changed during the refresh, so the result was discarded. Run /cpa refresh again.",

  // Refreshing
  refreshed: (models: number, blocked?: number) =>
    models === 0 && !blocked
      ? "The model list is up to date, but CLIProxyAPI offers no models."
      : `The model list is up to date. ${availability(models, blocked)}`,
  refreshFailed: (reason: string, remaining: "whole" | "partial" | "none") =>
    `The model list could not be refreshed. ${reason}\n${REMAINING[remaining]}`,
  notTakenOver:
    "OMP did not take over the new model list. Run /cpa refresh again. If that does not help, restart OMP, and check that its settings do not disable the provider.",

  // The current model of the session
  modelGone: (id: string) =>
    `CLIProxyAPI no longer offers ${id}, so nothing more is sent to it. Choose another model with /model.`,
  modelChanged: (id: string, { protocol, levels }: { protocol?: string; levels?: [string, string] }) =>
    [
      `CLIProxyAPI changed ${id}. The change applies from the next message.`,
      ...(protocol ? [`Its protocol is now ${protocol}.`] : []),
      ...(levels ? [`The thinking level changed from ${levels[0]} to ${levels[1]}.`] : []),
    ].join(" "),
  notSelected: (reason: string) =>
    `CLIProxyAPI changed the current model, but OMP could not take over the change. Choose the model again with /model. ${reason}`,
};
