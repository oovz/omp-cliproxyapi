import { DEFAULT_TIMEOUT_MS, TerminalSession, type WaitOptions } from "./terminal.ts";

/** Start of the line that holds OMP's composer, the input field at the bottom of the screen. */
const COMPOSER = "╰─";
/** The same line, but not the bottom border of a dialog that covers the composer. */
const OPEN_COMPOSER = /^╰─(?!─)/m;

/** OMP's interactive interface. */
export class TuiSession extends TerminalSession {
  /** Wait until the composer is on the screen. */
  async ready(): Promise<this> {
    await this.waitFor(OPEN_COMPOSER, { timeout: 60_000 });
    return this;
  }

  /** Type a message or slash command into the composer and send it. */
  async submit(line: string, { timeout = DEFAULT_TIMEOUT_MS }: WaitOptions = {}): Promise<void> {
    const unsent = `${COMPOSER} ${line}`;
    // After Escape, a dialog has to be gone first. On macOS and Linux, Escape directly followed by a
    // character is the same input as Alt with that character.
    await this.waitFor(OPEN_COMPOSER, { timeout });
    this.type(line);
    await this.waitFor(unsent, { timeout });
    // OMP draws the composer and accepts typing before it accepts Enter, and shows no difference.
    // Sending clears the composer at once, so a line that is still there after a second was not sent.
    const deadline = Date.now() + timeout;
    while (true) {
      this.press("enter");
      try {
        return await this.waitUntilGone(unsent, { timeout: 1_000 });
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
  }

  /** Quit with `/exit` and return the exit code. */
  async exit(): Promise<number> {
    await this.submit("/exit");
    return this.exited;
  }
}
