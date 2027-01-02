import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { discoverModels } from "../catalog/refresh.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../identity.ts";
import { hostText } from "../text/host.ts";
import { generateImage } from "./generate-image.ts";
import { login } from "./login.ts";
import { stream } from "./stream.ts";
import { webSearch } from "./web-search.ts";

export function registerProvider(pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER_ID, {
    baseUrl: PLACEHOLDER_BASE_URL,
    // Must stay the default even when no model uses it: with `openai-completions` OMP sends requests with the
    // key to find out what kind of server it is.
    api: "openai-responses",
    oauth: { name: hostText.providerName, login },
    fetchDynamicModels: discoverModels,
    // Lets OMP's adapter use one at all. Whether a message does is decided in `protocols/responses.ts`.
    rules: { "supports-websockets": true },
    stream,
    webSearch,
    generateImage,
  });
}
