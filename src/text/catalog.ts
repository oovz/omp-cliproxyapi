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

  superseded: "The connection or its settings changed during the refresh, so the result was discarded.",
};
