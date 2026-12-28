import { VERSION } from "@oh-my-pi/pi-coding-agent";
import { TESTED_OMP_VERSION } from "../identity.ts";
import { hostText } from "../text/host.ts";
import type { StatusItem } from "./index.ts";

export const hostStatus: StatusItem = () => describeHost(VERSION);

/** Nothing for a tested version. */
export const describeHost = (version: string): string[] =>
  Bun.semver.order(version, TESTED_OMP_VERSION) > 0 ? [hostText.untested(version, TESTED_OMP_VERSION)] : [];
