export const PROVIDER_ID = "cliproxyapi";
export const PROVIDER_NAME = "CLIProxyAPI";

// Not a mistake: some host requests never pass through this extension. An address that cannot exist keeps
// them from sending the key anywhere. Checked requests get the real address one by one.
// It must stay `https`: with `http`, an external proxy would be handed the key in plain text.
export const PLACEHOLDER_BASE_URL = "https://cliproxyapi.invalid/v1";
