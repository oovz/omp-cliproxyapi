import { PROTOCOLS } from "../catalog/models.ts";
import { currentSnapshot } from "../catalog/snapshot.ts";
import { protocolName } from "../text/protocol.ts";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, byDefault, byOwner, noList, gone, changed } = statusText.protocol;

/** The protocol of the current model and why it has this one, or why nothing is sent to it. */
export const protocolStatus = optimization(label, (model, _ctx, id) => {
  const snapshot = currentSnapshot();
  if (!snapshot) return noList;
  if (!Object.hasOwn(snapshot.rows, id)) return gone;
  if (snapshot.rows[id]?.api !== model.api) return changed;
  const owners = PROTOCOLS.find(({ api }) => api === model.api)?.owners ?? [];
  const name = protocolName(model.api);
  return owners.length > 0 ? byOwner(name, owners) : byDefault(name);
});
