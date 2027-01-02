/** As OMP names it under "Providers" in its settings. */
export const WEBSOCKET_SETTING = '"OpenAI Responses WebSockets"';

export const hostText = {
  providerName: "CLIProxyAPI",
  missingMethods: (names: string[]) => `missing extension methods: ${names.join(", ")}`,
  untested: (current: string, tested: string) =>
    `OMP ${current} is untested with this version of omp-cliproxyapi. The latest tested version is ${tested}.`,
  unavailableCommand: "Show why CLIProxyAPI is unavailable",
  tooOld: (current: string, minimum: string) =>
    `CLIProxyAPI needs OMP ${minimum} or later. This is OMP ${current}. Run "omp update", then restart OMP.`,
  unsupported: (current: string, reason: string) =>
    `This version of omp-cliproxyapi does not support OMP ${current}. Look for an update of the extension. Details: ${reason}`,
};
