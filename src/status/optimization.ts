import type { Model } from "@oh-my-pi/pi-ai/types";
import type { Resolution } from "../provider/route.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";
import type { Preferences } from "./omp-settings.ts";

export interface Current extends Preferences {
  model: Model;
  /** Missing when the host may change the requested ID at dispatch time. */
  route?: Resolution;
}

/** One line for a model of this provider, or an explanation when the model belongs to another. */
export function optimization(label: string, describe: (current: Current) => string): StatusItem {
  return ({ current }) => [statusText.line(label, current ? describe(current) : statusText.otherProvider)];
}
