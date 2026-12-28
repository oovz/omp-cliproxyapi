import { PROVIDER_ID } from "../identity.ts";
import { isMerged, realModelId } from "../protocols/merged-models.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, state } = statusText.realModel;

/** Only for a pair that OMP shows as one model. Every other model is asked under the name that OMP shows. */
export const realModelStatus: StatusItem = ({ model }, level) =>
  model?.provider === PROVIDER_ID && isMerged(model)
    ? [statusText.line(label, state(realModelId(model, level)))]
    : [];
