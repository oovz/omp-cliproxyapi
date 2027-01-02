import { isMerged } from "../protocols/merged-models.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, state, uncertain } = statusText.realModel;

export const realModelStatus: StatusItem = ({ current }) => {
  if (!current || !isMerged(current.model)) return [];
  return [statusText.line(label, current.route ? state(current.route.modelId) : uncertain)];
};
