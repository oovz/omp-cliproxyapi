import { realIds } from "../catalog/host-list.ts";
import { PROTOCOLS } from "../catalog/models.ts";
import { currentSnapshot } from "../catalog/snapshot.ts";
import { protocolName } from "../text/protocol.ts";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, byDefault, byOwner, noList, gone, changed } = statusText.protocol;

/** The protocol of the current model and why it has this one, or why nothing is sent to it. */
export const protocolStatus = optimization(label, (model) => {
  const snapshot = currentSnapshot();
  if (!snapshot) return noList;
  const id = realIds(model).find((id) => Object.hasOwn(snapshot.rows, id));
  if (id === undefined) return gone;
  if (snapshot.rows[id]?.api !== model.api) return changed;
  const owners = PROTOCOLS.find(({ api }) => api === model.api)?.owners ?? [];
  const name = protocolName(model.api);
  return owners.length > 0 ? byOwner(name, owners) : byDefault(name);
});
