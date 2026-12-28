import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { explain } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { protocolName } from "../text/protocol.ts";
import { realIds } from "./host-list.ts";
import { currentSnapshot } from "./snapshot.ts";

type Model = NonNullable<ExtensionContext["model"]>;

/** Everything that decides how a model is used. OMP keeps the old values until the model is selected again. */
const COMPARED = [
  ...["api", "requestModelId", "contextWindow", "maxTokens", "omitMaxOutputTokens"],
  ...["input", "reasoning", "thinking", "compat"],
] as (keyof Model)[];

const isSame = (one: Model, other: Model) =>
  COMPARED.every((field) => Bun.deepEquals(one[field], other[field]));

/** Keeps the selected model of one main session equal to the model of the same ID in OMP's list. */
export class CurrentModel {
  readonly #pi: ExtensionAPI;
  /** The context of `session_start`, whose `model` is always the present one. */
  readonly #ctx: ExtensionContext;
  #queue = Promise.resolve();
  #replying = false;
  #isDue = false;
  #isClosed = false;
  /** What OMP was given last. */
  #given: Model | undefined;
  /** The missing model that the user has been told about. */
  #reported: string | undefined;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
    this.#pi = pi;
    this.#ctx = ctx;
  }

  /** Compare with the list and select again if needed. During a reply that has to wait for its end. */
  update(): Promise<void> {
    this.#queue = this.#queue
      .then(() => this.#update())
      .catch((error) => this.#notify(catalogText.notSelected(explain(error))));
    return this.#queue;
  }

  replyStarted(): void {
    this.#replying = true;
  }

  /** The reply is over, and OMP does not continue it by itself. */
  replyEnded(): void {
    // The next message can have started before this event arrived.
    this.#replying = !this.#ctx.isIdle();
  }

  /** Do now what had to wait for the end of a reply. */
  async catchUp(): Promise<void> {
    if (this.#isDue) await this.update();
  }

  close(): void {
    this.#isClosed = true;
  }

  async #update(): Promise<void> {
    const { model, modelRegistry } = this.#ctx;
    if (this.#isClosed) return;
    this.#isDue = this.#replying || !this.#ctx.isIdle();
    if (this.#isDue || model?.provider !== PROVIDER_ID) return;
    const listed = modelRegistry.getProviderModels(PROVIDER_ID).find(({ id }) => id === model.id);
    if (!listed) return this.#reportMissing(model);
    this.#reported = undefined;
    // Selecting ends the use of a fallback model and is recorded in the session, so never without need.
    if (isSame(model, listed)) return;
    // OMP fits some values to the settings of the session. Giving it the same model again changes nothing.
    if (this.#given?.id === model.id && isSame(this.#given, listed)) return;

    const level = this.#pi.getThinkingLevel();
    if (!(await this.#pi.setModel(listed))) return;
    this.#given = listed;
    const selected = this.#ctx.model;
    if (selected?.id !== model.id || isSame(model, selected)) return;
    this.#notify(
      catalogText.modelChanged(model.id, {
        protocol: selected.api === model.api ? undefined : protocolName(selected.api),
        levels: levelChange(level, this.#pi.getThinkingLevel()),
      }),
    );
  }

  #reportMissing(model: Model): void {
    // Without a list of the current connection, for example after /logout, nobody has said that it is gone.
    const snapshot = currentSnapshot();
    if (!snapshot || this.#reported === model.id) return;
    // OMP can also have merged it with another model. It then still works.
    if (realIds(model).some((id) => Object.hasOwn(snapshot.rows, id))) return;
    this.#reported = model.id;
    this.#notify(catalogText.modelGone(model.id));
  }

  #notify(message: string): void {
    const { hasUI, ui } = this.#ctx;
    if (hasUI && !this.#isClosed) ui.notify(message, "warning");
  }
}

/** OMP picks another level by itself if the model no longer has the chosen one. */
function levelChange(before = "off", after = "off"): [string, string] | undefined {
  return before === after ? undefined : [before, after];
}
