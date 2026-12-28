export const hostText = {
  unavailableCommand: "Show why CLIProxyAPI is unavailable",
  tooOld: (current: string, minimum: string) =>
    `CLIProxyAPI needs OMP ${minimum} or later. This is OMP ${current}. Run "omp update", then restart OMP.`,
  unsupported: (current: string, reason: string) =>
    `This version of omp-cliproxyapi does not support OMP ${current}. Look for an update of the extension. Details: ${reason}`,
};
