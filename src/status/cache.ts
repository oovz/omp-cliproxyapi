import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown } = statusText.cache;

export const cacheStatus = optimization(label, ({ cache }) =>
  cache === undefined ? unknown : cache ? on : off,
);
