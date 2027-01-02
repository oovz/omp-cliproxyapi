import xterm from "@xterm/headless";
import type { Subprocess } from "bun";
import { killTree, track, withTimeout } from "./process.ts";

export const DEFAULT_TIMEOUT_MS = 20_000;

const KEYS = {
  enter: "\r",
  escape: "\x1b",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+u": "\x15",
} as const;

export type Key = keyof typeof KEYS;

export interface TerminalOptions {
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface WaitOptions {
  timeout?: number;
}

/** Characters OMP draws in place of hidden input. */
const MASK = /[•*]/g;

/** Text without whitespace and box borders, so a value wrapped inside a dialog is still found. */
const squash = (text: string) => text.replace(/[\s│]/g, "");

/**
 * A program running in a real pseudo-terminal. Tests read what a user would see:
 * the screen after escape sequences are applied, not the raw output.
 */
export class TerminalSession implements AsyncDisposable {
  readonly #terminal: xterm.Terminal;
  readonly #child: Subprocess;
  readonly #frames: string[] = [];
  readonly #secrets = new Set<string>();
  #changed = Promise.withResolvers<void>();

  constructor(command: string[], { cwd, env, cols = 120, rows = 50 }: TerminalOptions) {
    this.#terminal = new xterm.Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
    this.#child = track(
      Bun.spawn(command, {
        cwd,
        env,
        terminal: {
          cols,
          rows,
          name: "xterm-256color",
          data: (_pty, data) => this.#terminal.write(data, () => this.#recordFrame()),
        },
      }),
    );
    // Programs ask the terminal about itself and wait for the answers.
    this.#terminal.onData((reply) => this.#write(reply));
    void this.#child.exited.then(() => this.#notify());
  }

  get pid(): number {
    return this.#child.pid;
  }

  /** Resolves with the exit code once the program ends. */
  get exited(): Promise<number> {
    return this.#child.exited;
  }

  /** The visible screen as text, without trailing spaces. */
  screen(): string {
    const buffer = this.#terminal.buffer.active;
    return this.#lines(buffer.viewportY, buffer.viewportY + this.#terminal.rows);
  }

  /** Everything still in the scrollback, followed by the visible screen. */
  history(): string {
    return this.#lines(0, this.#terminal.buffer.active.length);
  }

  /** Whether `text` was on the screen at any moment, including moments no test looked at. */
  everShown(text: string): boolean {
    const wanted = squash(text);
    return this.#frames.some((frame) => squash(frame).includes(wanted));
  }

  /** Wait until the screen contains `expected`. Resolves with the matched text. */
  async waitFor(
    expected: string | RegExp,
    { timeout = DEFAULT_TIMEOUT_MS }: WaitOptions = {},
  ): Promise<string> {
    const match = await this.#until(() => {
      const screen = this.screen();
      if (typeof expected === "string") return screen.includes(expected) ? expected : undefined;
      return screen.match(expected)?.[0];
    }, timeout);
    if (match === undefined) throw new Error(this.#explain(`did not show ${String(expected)}`));
    return match;
  }

  /** Wait until the screen no longer contains `unexpected`. */
  async waitUntilGone(
    unexpected: string | RegExp,
    { timeout = DEFAULT_TIMEOUT_MS }: WaitOptions = {},
  ): Promise<void> {
    const gone = await this.#until(() => {
      const screen = this.screen();
      const present = typeof unexpected === "string" ? screen.includes(unexpected) : unexpected.test(screen);
      return present ? undefined : true;
    }, timeout);
    if (!gone) throw new Error(this.#explain(`still shows ${String(unexpected)}`));
  }

  /** Send characters as typed. */
  type(text: string): void {
    this.#write(text);
  }

  /** Send text as a terminal does for a paste. A program can treat this differently from typing. */
  paste(text: string): void {
    this.#write(`\x1b[200~${text}\x1b[201~`);
  }

  press(...keys: Key[]): void {
    for (const key of keys) this.#write(KEYS[key]);
  }

  /** Wait for a prompt, then answer it. */
  async answer(prompt: string | RegExp, line: string, options?: WaitOptions): Promise<void> {
    await this.waitFor(prompt, options);
    if (line) this.type(line);
    this.press("enter");
  }

  /**
   * Type or paste into a field that must hide its input. Fails unless one mask character appears for
   * each character and no part of the value longer than three characters is drawn until then. What is drawn
   * later is not checked here, use `everShown` for that. Later failure messages leave out the whole value,
   * also if the terminal wrapped it, but not a mere part of it.
   */
  async typeSecret(
    value: string,
    { timeout = DEFAULT_TIMEOUT_MS, paste = false }: WaitOptions & { paste?: boolean } = {},
  ): Promise<void> {
    if (value.length < 8)
      throw new Error("Use a secret of at least 8 characters, so that leaks are recognizable");
    this.#secrets.add(value);
    const parts = recognizableParts(value, this.screen());
    const masksBefore = this.#maskCount();
    const framesBefore = this.#frames.length;
    if (paste) this.paste(value);
    else this.type(value);
    const outcome = await this.#until(() => {
      if (this.#frames.slice(framesBefore).some((frame) => containsAny(frame, parts))) return "visible";
      return this.#maskCount() - masksBefore >= value.length ? "masked" : undefined;
    }, timeout);
    if (outcome === "visible") throw new Error(this.#explain("shows the typed secret"));
    if (outcome === undefined)
      throw new Error(this.#explain("did not acknowledge the typed secret with a mask"));
  }

  /** End the program and close the pseudo-terminal. Safe to call more than once. */
  async [Symbol.asyncDispose](): Promise<void> {
    await killTree(this.#child);
    // Windows keeps the working directory locked until the pseudo-terminal is closed.
    this.#child.terminal?.close();
  }

  #write(data: string): void {
    if (this.#child.exitCode === null && !this.#child.terminal?.closed) this.#child.terminal?.write(data);
  }

  #lines(from: number, to: number): string {
    const buffer = this.#terminal.buffer.active;
    const lines: string[] = [];
    for (let row = from; row < to; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
    return lines.join("\n").trimEnd();
  }

  #maskCount(): number {
    return this.screen().match(MASK)?.length ?? 0;
  }

  #recordFrame(): void {
    const screen = this.screen();
    if (screen !== this.#frames.at(-1)) this.#frames.push(screen);
    this.#notify();
  }

  #notify(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers();
  }

  /** Re-evaluate `probe` after every screen change until it returns a value, time runs out or the program ends. */
  async #until<T>(probe: () => T | undefined, timeout: number): Promise<T | undefined> {
    const deadline = Date.now() + timeout;
    while (true) {
      const ended = this.#child.exitCode !== null;
      const result = probe();
      const remaining = deadline - Date.now();
      if (result !== undefined || remaining <= 0) return result;
      if (ended) {
        // The last output can arrive just after the exit.
        await Bun.sleep(200);
        return probe();
      }
      await withTimeout(this.#changed.promise, remaining, () => "").catch(() => {});
    }
  }

  #explain(problem: string): string {
    let screen = this.screen();
    for (const secret of this.#secrets) {
      const characters = [...secret].map((character) => RegExp.escape(character));
      screen = screen.replace(new RegExp(characters.join("[\\s│]*"), "g"), "<secret>");
    }
    const state = this.#child.exitCode === null ? "running" : `exited with ${this.#child.exitCode}`;
    return `The terminal ${problem} (program ${state}). Screen:\n${screen}`;
  }
}

/** Four-character pieces of `secret` that were not already on the screen for another reason. */
function recognizableParts(secret: string, screen: string): string[] {
  const before = squash(screen);
  const parts: string[] = [];
  for (let start = 0; start + 4 <= secret.length; start++) {
    const part = secret.slice(start, start + 4);
    if (!before.includes(part)) parts.push(part);
  }
  return parts;
}

function containsAny(frame: string, parts: string[]): boolean {
  const text = squash(frame);
  return parts.some((part) => text.includes(part));
}
