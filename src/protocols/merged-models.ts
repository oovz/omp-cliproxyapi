import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";

// OMP shows pairs such as `x` and `x-thinking` as one model. It asks the first one while reasoning is off and
// the second one at every level.

/**
 * The ID of the model that is really asked at this reasoning level. Without a level, or with "off", reasoning
 * is off. This is the only rule for it: sending and everything that explains it to the user must agree.
 */
export const realModelId = (model: Model<Api>, level: string | undefined): string =>
  resolveWireModelId(model, level as Effort | undefined);

/** Whether this model stands for such a pair. */
export const isMerged = ({ thinking }: Model<Api>): boolean => thinking?.effortRouting !== undefined;
