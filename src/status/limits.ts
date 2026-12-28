import type { Model } from "@oh-my-pi/pi-ai/types";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type Announced, validAnnounced } from "../catalog/announced.ts";
import { realIds } from "../catalog/host-list.ts";
import { PROTOCOLS } from "../catalog/models.ts";
import { currentSnapshot } from "../catalog/snapshot.ts";
import { PROVIDER_ID } from "../identity.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, window, output, input, levels, unknown, tokens, notSent, noLevels, differs } =
  statusText.limits;

/**
 * The limits, input types and levels of the current model as OMP uses them. They can differ from what
 * CLIProxyAPI announces, because OMP has rules for some model names and the user has `modelOverrides`. The
 * extension does not work against either, it only names the difference.
 */
export const limitsStatus: StatusItem = ({ model }) => {
  if (model?.provider !== PROVIDER_ID) return [statusText.line(label, statusText.otherProvider)];
  const announced = announcedFor(model);
  const { contextWindow, maxTokens } = model;
  const maximum = maxTokens === null ? unknown : tokens(maxTokens);
  return [
    statusText.line(
      window,
      contextWindow === null
        ? unknown
        : tokens(contextWindow) +
            // CLIProxyAPI announces the larger window too. OMP uses it only if the user wants that.
            compare(contextWindow, contextWindow !== model.maxContextWindow && announced.contextWindow),
    ),
    statusText.line(
      output,
      isLimitSent(model) ? maximum + compare(maxTokens, announced.maxTokens) : notSent(maximum),
    ),
    statusText.line(
      input,
      model.input.join(", ") + compare(model.input.join(", "), announced.input?.join(", ")),
    ),
    statusText.line(levels, getSupportedEfforts(model).join(", ") || noLevels),
  ];
};

/** `announced` is falsy if CLIProxyAPI says nothing that could be compared. */
const compare = <T extends number | string>(used: T | null, announced: T | false | undefined): string =>
  announced && used !== announced
    ? differs(typeof announced === "number" ? announced.toLocaleString("en-US") : announced)
    : "";

function announcedFor(model: Model): Announced {
  const [id = model.id, ...others] = new Set(realIds(model));
  // OMP makes up the limits of a merged pair from both models, so neither of them alone is the measure.
  if (others.length > 0) return {};
  const { rows = {} } = currentSnapshot() ?? {};
  return validAnnounced((Object.hasOwn(rows, id) && rows[id]?.announced) || {});
}

function isLimitSent({ api, omitMaxOutputTokens }: Model): boolean {
  return (
    !omitMaxOutputTokens || PROTOCOLS.find((protocol) => protocol.api === api)?.requiresMaxTokens === true
  );
}
