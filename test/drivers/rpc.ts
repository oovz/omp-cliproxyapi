import { killTree, track, withTimeout } from "./process.ts";
import { DEFAULT_TIMEOUT_MS } from "./terminal.ts";

/** One line of OMP's RPC output. */
export interface RpcFrame {
  type: string;
  [field: string]: unknown;
}

export interface RpcTurn {
  /** `local` means that no model turn started, as for extension commands. */
  status: "completed" | "aborted" | "error" | "local";
  /** The provider's error text when `status` is `error`. */
  error?: string;
  /** Text of the last assistant message, empty if there was none. */
  text: string;
  /** Every frame written between the prompt and its result. */
  frames: RpcFrame[];
}

export type DialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };

export interface RpcOptions {
  cwd: string;
  env: Record<string, string>;
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

/** `omp --mode rpc`, driven through its documented JSON lines. */
export class RpcSession implements AsyncDisposable {
  /** Every frame received so far, in order. */
  readonly frames: RpcFrame[] = [];
  readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly #stderr: Promise<string>;
  readonly #answers: { title: string | RegExp; answer: DialogAnswer }[] = [];
  #changed = Promise.withResolvers<void>();
  #nextId = 1;

  constructor(command: string[], { cwd, env }: RpcOptions) {
    this.#child = track(
      Bun.spawn(command, {
        cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      }),
    );
    this.#stderr = new Response(this.#child.stderr).text();
    void this.#read();
  }

  get pid(): number {
    return this.#child.pid;
  }

  get exited(): Promise<number> {
    return this.#child.exited;
  }

  /** Send a command and return its `data`. Rejects when OMP reports a failure. */
  async request<T = unknown>(
    command: { type: string; [field: string]: unknown },
    { timeout = DEFAULT_TIMEOUT_MS }: { timeout?: number } = {},
  ): Promise<T> {
    const id = this.#send(command);
    const response = await this.waitFor((frame) => frame.type === "response" && frame.id === id, { timeout });
    if (response.success !== true) throw new Error(`RPC ${command.type} failed: ${String(response.error)}`);
    return response.data as T;
  }

  /** Send user input, including slash commands, and wait until OMP has finished with it. */
  async prompt(
    message: string,
    {
      timeout = DEFAULT_TIMEOUT_MS,
      images,
    }: { timeout?: number; images?: { data: string; mimeType: string }[] } = {},
  ): Promise<RpcTurn> {
    const from = this.frames.length;
    const attached = images?.map((image) => ({ type: "image", ...image }));
    const id = this.#send({ type: "prompt", message, ...(attached ? { images: attached } : {}) });
    const isLocal = (frame: RpcFrame) =>
      frame.type === "response" &&
      frame.id === id &&
      (frame.data as { agentInvoked?: boolean } | undefined)?.agentInvoked === false;
    const end = await this.waitFor(
      (frame) =>
        isLocal(frame) ||
        (frame.type === "response" && frame.id === id && frame.success === false) ||
        (frame.type === "prompt_result" && frame.id === id),
      { from, timeout },
    );
    if (end.type === "response" && end.success === false)
      throw new Error(`RPC prompt failed: ${String(end.error)}`);
    const frames = this.frames.slice(from);
    return {
      status: isLocal(end) || end.agentInvoked === false ? "local" : (end.status as RpcTurn["status"]),
      error: (end.error as { message?: string } | undefined)?.message,
      text: lastAssistantText(frames),
      frames,
    };
  }

  /** Answer the next dialog whose title matches. Register answers before sending the command that opens it. */
  onDialog(title: string | RegExp, answer: DialogAnswer): void {
    this.#answers.push({ title, answer });
  }

  /** Resolve with the first frame, at or after index `from`, for which `matches` is true. */
  async waitFor(
    matches: (frame: RpcFrame) => boolean,
    { from = 0, timeout = DEFAULT_TIMEOUT_MS }: { from?: number; timeout?: number } = {},
  ): Promise<RpcFrame> {
    const deadline = Date.now() + timeout;
    let next = from;
    while (true) {
      const ended = this.#child.exitCode !== null;
      for (; next < this.frames.length; next++) {
        const frame = this.frames[next];
        if (frame && matches(frame)) return frame;
      }
      const remaining = deadline - Date.now();
      if (ended || remaining <= 0) break;
      await withTimeout(this.#changed.promise, remaining, () => "").catch(() => {});
    }
    const seen = this.frames.slice(from).map((frame) => frame.type);
    const state = this.#child.exitCode === null ? "is still running" : `exited with ${this.#child.exitCode}`;
    const stderr = this.#child.exitCode === null ? "" : `\n${await this.#stderr}`;
    throw new Error(
      `The expected RPC frame did not arrive. OMP ${state}. Frames: ${seen.join(", ")}${stderr}`,
    );
  }

  /** Close the input, as a host does to end the session, and wait for a normal exit. */
  async close(): Promise<{ exitCode: number; stderr: string }> {
    this.#child.stdin.end();
    const exitCode = await withTimeout(
      this.exited,
      DEFAULT_TIMEOUT_MS,
      () => "OMP did not exit after its input closed",
    );
    return { exitCode, stderr: await this.#stderr };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await killTree(this.#child);
  }

  #send(frame: { type: string; [field: string]: unknown }): string {
    const id = `test-${this.#nextId++}`;
    this.#write({ id, ...frame });
    return id;
  }

  #write(frame: object): void {
    this.#child.stdin.write(`${JSON.stringify(frame)}\n`);
    this.#child.stdin.flush();
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of this.#child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) this.#receive(JSON.parse(line));
      this.#notify();
    }
    await this.exited;
    this.#notify();
  }

  #receive(frame: RpcFrame): void {
    this.frames.push(frame);
    if (frame.type !== "extension_ui_request" || !DIALOGS.has(String(frame.method))) return;
    const title = String(frame.title ?? "");
    const index = this.#answers.findIndex(({ title: wanted }) =>
      typeof wanted === "string" ? title.includes(wanted) : wanted.test(title),
    );
    // An unexpected dialog is dismissed, so that a scenario fails on its assertion and not on a timeout.
    const answer = index < 0 ? { cancelled: true } : this.#answers.splice(index, 1)[0]?.answer;
    this.#write({ type: "extension_ui_response", id: frame.id, ...answer });
  }

  #notify(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers();
  }
}

function lastAssistantText(frames: RpcFrame[]): string {
  for (const frame of frames.toReversed()) {
    const message = frame.message as
      | { role?: string; content?: { type: string; text?: string }[] }
      | undefined;
    if (frame.type !== "message_end" || message?.role !== "assistant") continue;
    return (message.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}
