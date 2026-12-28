// VERSION is the only host value this file may import statically, also through the modules it imports. A host
// that lacks a statically imported name fails the whole extension before any code here runs, and OMP then
// shows a load error in place of the explanations below. Everything else belongs in modules reached from
// extension.ts.
import { type ExtensionAPI, VERSION } from "@oh-my-pi/pi-coding-agent";
import { hostText } from "./text/host.ts";
import { registerUnavailable } from "./unavailable.ts";

const MINIMUM_OMP_VERSION = "19.8.14";

/** The part of the extension that needs a compatible host. */
export interface Implementation {
  /** Host methods that `register` or anything it registers will call. */
  requiredMethods: readonly (keyof ExtensionAPI)[];
  register(pi: ExtensionAPI): void;
}

export default function (pi: ExtensionAPI): Promise<void> {
  return activate(pi, VERSION, () => import("./extension.ts"));
}

export async function activate(
  pi: ExtensionAPI,
  ompVersion: string,
  load: () => Promise<Implementation>,
): Promise<void> {
  if (Bun.semver.order(ompVersion, MINIMUM_OMP_VERSION) < 0) {
    registerUnavailable(pi, hostText.tooOld(ompVersion, MINIMUM_OMP_VERSION));
    return;
  }

  let implementation: Implementation;
  try {
    implementation = await load();
    const missing = implementation.requiredMethods.filter((name) => typeof pi[name] !== "function");
    if (missing.length > 0) throw new Error(`missing extension methods: ${missing.join(", ")}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    registerUnavailable(pi, hostText.unsupported(ompVersion, reason));
    return;
  }
  implementation.register(pi);
}
