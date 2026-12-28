import { readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, on, off, unknown } = statusText.routing;

export const routingStatus: StatusItem = () => [statusText.line(label, state())];

function state(): string {
  try {
    return readConfig().routeByModelFamily ? on : off;
  } catch (error) {
    if (error instanceof Refusal) return unknown;
    throw error;
  }
}
