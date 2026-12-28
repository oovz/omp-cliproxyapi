/**
 * The extension stopped on purpose. The message says why and what the user can do, and never contains a key.
 * Anything else that is thrown is a bug or a failure of the system.
 */
export class Refusal extends Error {
  override name = "Refusal";

  /**
   * OMP decides from the wording of an error whether to repeat a request, and takes a number in a path for an
   * HTTP status. So for whatever inference can throw, text that the user controls belongs only in `notice`.
   */
  constructor(
    message: string,
    /** The same for the user, with details. Show this one wherever the extension shows the text itself. */
    readonly notice = message,
  ) {
    super(message);
  }
}

/** What to tell the user about something that was thrown. */
export function explain(error: unknown): string {
  if (error instanceof Refusal) return error.notice;
  return error instanceof Error ? error.message : String(error);
}
