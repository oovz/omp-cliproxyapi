import { statusText } from "../text/status.ts";
import type { Profile } from "./connection.ts";

const { label, on, off, unknown } = statusText.routing;

export const routingStatus = ({ config }: Profile) => [
  statusText.line(label, !config ? unknown : config.routeByModelFamily ? on : off),
];
