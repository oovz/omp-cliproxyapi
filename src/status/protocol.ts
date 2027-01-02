import { protocolName } from "../text/protocol.ts";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, byDefault, byOwner } = statusText.protocol;

export const protocolStatus = optimization(label, ({ route }) => {
  if (!route) return statusText.realModel.uncertain;
  if (route.issue) return statusText.protocol[route.issue];
  const { api, owners } = route.protocol;
  return owners.length > 0 ? byOwner(protocolName(api), owners) : byDefault(protocolName(api));
});
