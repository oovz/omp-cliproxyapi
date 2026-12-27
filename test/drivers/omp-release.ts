import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { pinnedDownload } from "./download.ts";

/** The only OMP version the tests drive. It never follows the OMP installed on this machine. */
export const OMP_VERSION = "19.8.14";

const BASE_URL = `https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}`;

/** Digests from the release's SHA256SUMS.txt. */
const BINARIES: Record<string, { asset: string; sha256: string }> = {
  "win32-x64": {
    asset: "omp-windows-x64.exe",
    sha256: "39960c219654fc6f524d97d54120c58e21710af6ce16b7c6066ef4edb5fa8872",
  },
  "darwin-arm64": {
    asset: "omp-darwin-arm64",
    sha256: "47c2af460568b8cab892eae098e7580044b381178ff5e7bf6176e1ae2679dc8d",
  },
  "linux-x64": {
    asset: "omp-linux-x64",
    sha256: "91383cac9bee60ff5c4c8434a4121766828c4b1e2639c5ef4e0a85637c6a725a",
  },
};

let executable: Promise<string> | undefined;

/** Path of the pinned OMP binary, downloaded and verified once per test process. */
export function ompExecutable(): Promise<string> {
  executable ??= (async () => {
    const platform = `${process.platform}-${process.arch}`;
    const binary = BINARIES[platform];
    if (!binary) throw new Error(`No pinned OMP ${OMP_VERSION} binary for ${platform}`);
    const path = await pinnedDownload({
      url: `${BASE_URL}/${binary.asset}`,
      sha256: binary.sha256,
      file: join(`omp-${OMP_VERSION}`, binary.asset),
    });
    if (process.platform !== "win32") await chmod(path, 0o755);
    return path;
  })();
  return executable;
}
