export const PROVIDER_ID = "cliproxyapi";

/** The newest OMP that this version was tested with. Later ones are allowed, but the status says so. */
export const TESTED_OMP_VERSION = "19.8.14";

// Some host requests skip the hooks. This keeps them away from real and historical service addresses.
// HTTPS protects the key from an ordinary proxy, not from a trusted proxy that terminates TLS.
export const PLACEHOLDER_BASE_URL = "https://cliproxyapi.invalid/v1";
