import { killTree, track, withTimeout } from "./process.ts";
import type { RpcOptions } from "./rpc.ts";
import { DEFAULT_TIMEOUT_MS } from "./terminal.ts";

interface Message {
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
}

/**
 * `omp acp`, as an editor runs it. It is the way to open and close several main sessions in one process of the
 * released OMP.
 */
export class AcpConnection implements AsyncDisposable {
  readonly #child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  readonly #waiting = new Map<number, PromiseWithResolvers<unknown>>();
  #nextId = 1;

  constructor(command: string[], { cwd, env }: RpcOptions) {
    this.#child = track(
      Bun.spawn(command, {
        ...{ cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
        detached: process.platform !== "win32",
      }),
    );
    void this.#read();
  }

  async request<T = unknown>(method: string, params: object): Promise<T> {
    const id = this.#nextId++;
    const answer = Promise.withResolvers<unknown>();
    this.#waiting.set(id, answer);
    this.#write({ id, method, params });
    return (await withTimeout(answer.promise, DEFAULT_TIMEOUT_MS, () => `No answer to ${method}`)) as T;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await killTree(this.#child);
  }

  #write(message: object): void {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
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
    }
    for (const { reject } of this.#waiting.values()) reject(new Error("OMP ended"));
  }

  #receive({ id, method, result, error }: Message): void {
    if (id === undefined) return;
    if (method !== undefined) {
      // Nothing that OMP can ask an editor is offered.
      this.#write({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const answer = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (error === undefined) answer?.resolve(result);
    else answer?.reject(new Error(`OMP refused: ${JSON.stringify(error)}`));
  }
}
