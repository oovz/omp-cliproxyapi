import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Bench } from "../bench/index.ts";
import type { MessageFacts } from "../bench/record.ts";
import type { IncomingCall, Reply, ToolCall, Upstream } from "../bench/upstream.ts";
import type { OmpProfile, RpcFrame, RpcSession, TuiSession } from "../drivers/index.ts";

/** Files of the extension in the agent directory. */
export const CONFIG = "omp-cliproxyapi.json";
export const SNAPSHOT = "omp-cliproxyapi-catalog.json";

/** Setting of OMP that allows WebSockets. It is off by default. */
export const WEBSOCKETS = "providers.openaiResponsesWebsockets";

/** Questions of `/cpa url` and `/cpa key`, and the answers to the first one. */
export const WHICH_KEY = "Which API key";
export const KEEP = "Keep the current key";
export const NEW = "Enter a new key";
export const KEY_QUESTION = "API key for http";

/** Matches a text that the terminal may have wrapped anywhere. Spaces and line breaks do not count. */
export const wrapped = (text: string): RegExp =>
  new RegExp([...text.replace(/\s/g, "")].map((character) => RegExp.escape(character)).join("\\s*"));

/** The question of `/login` for the key. The last part is OMP's, and only there while the question is open. */
export const KEY_FIELD = /API key for[\s\S]*to submit/;

/** Answer the questions of `/login`. Without an address, only Enter is pressed. */
export async function answerLogin(tui: TuiSession, key: string, address = "") {
  await tui.submit("/login cliproxyapi");
  await tui.answer("CLIProxyAPI address", address);
  await tui.waitFor(KEY_FIELD);
  await tui.typeSecret(key);
  tui.press("enter");
}

/** Answer the questions of `omp login cliproxyapi`, which shows what is typed. */
export async function ompLogin(
  omp: OmpProfile,
  address: string,
  key: string,
  env?: Record<string, string>,
): Promise<{ exitCode: number; output: string }> {
  const terminal = omp.login("cliproxyapi", { env });
  await terminal.answer("CLIProxyAPI address", address);
  await terminal.answer(wrapped("use /login inside OMP to hide it):"), key);
  return { exitCode: await terminal.exited, output: terminal.history() };
}

/** Prepare a profile that is signed in, for scenarios about something else. */
export async function signIn(omp: OmpProfile, bench: Bench, port = "main"): Promise<void> {
  const { exitCode, output } = await ompLogin(omp, bench.proxy.url(port), bench.keys.primary);
  if (exitCode !== 0)
    throw new Error(`Signing in failed:\n${output.replaceAll(bench.keys.primary, "<key>")}`);
}

/**
 * An extension that used the same provider ID before. It stored the real address and, as its login, either a
 * key or what an OAuth sign-in returns.
 */
export const oldExtension = (options: {
  address: string;
  login: string | { access: string; refresh: string; expires: number };
  api: string;
  model: { id: string; name: string };
}) => `
  export default (pi) => pi.registerProvider("cliproxyapi", {
    baseUrl: ${JSON.stringify(options.address)},
    api: ${JSON.stringify(options.api)},
    oauth: { name: "Old", login: async () => (${JSON.stringify(options.login)}) },
    fetchDynamicModels: async () => [{
      ...${JSON.stringify(options.model)}, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
    }],
  });`;

/** Logins of the provider that OMP would use, as OMP stores them. OMP keeps replaced ones, marked as disabled. */
export function activeLogins(omp: OmpProfile): Record<string, unknown>[] {
  const db = new Database(join(omp.agentDir, "agent.db"), { readonly: true });
  try {
    const query =
      "SELECT data FROM auth_credentials WHERE provider = 'cliproxyapi' AND disabled_cause IS NULL";
    return (db.query(query).all() as { data: string }[]).map(({ data }) => JSON.parse(data));
  } finally {
    db.close();
  }
}

/**
 * Make the lists that OMP keeps older. After two hours OMP refreshes them by itself at the next start, after
 * five minutes when the user opens the list of models.
 */
export function ageModels(omp: OmpProfile, minutes = 180) {
  const db = new Database(join(omp.agentDir, "models.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const old = Date.now() - minutes * 60_000;
    db.run("UPDATE model_cache SET updated_at = ?", [old]);
    db.run("UPDATE model_cache_freshness SET updated_at = ?, payload_updated_at = ?", [old, old]);
  } finally {
    db.close();
  }
}

/**
 * The models that OMP recorded in its conversations, in order. It adds one for every selection, also of the
 * same model. All conversations of the profile, or only that with this ID.
 */
export async function selections(omp: OmpProfile, sessionId = ""): Promise<string[]> {
  const files = new Bun.Glob(`**/*${sessionId}*.jsonl`).scan({ cwd: omp.agentDir, absolute: true });
  const texts = await Promise.all((await Array.fromAsync(files)).map((path) => Bun.file(path).text()));
  return texts
    .flatMap((text) => text.trim().split("\n"))
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === "model_change")
    .map(({ model }) => String(model));
}

/** Wait until the proxy has seen this many requests. */
export async function requested(bench: Bench, count: number) {
  const deadline = Date.now() + 10_000;
  while (bench.proxy.requests.length < count) {
    if (Date.now() > deadline) throw new Error(`Only ${bench.proxy.requests.length} requests arrived`);
    await Bun.sleep(20);
  }
}

/** Resolves once the upstream has the request with this number and holds back its answer. */
export async function stalled({ requests }: Upstream, number: number) {
  while (!requests[number - 1]?.faults.length) await Bun.sleep(10);
}

/** Everything that asked a model for something, in order. */
export const inference = (bench: Bench) =>
  bench.proxy.requests.filter(({ upgrade, method }) => upgrade || method === "POST");
export const attempts = (bench: Bench) =>
  inference(bench).map(({ upgrade, client }) => `${upgrade ? "handshake" : "request"} ${client.status}`);

/** Whether OMP passes on a part of a reply with this frame, such as `text_delta`. */
export function isUpdate({ type, assistantMessageEvent: event }: RpcFrame, kind: string): boolean {
  return type === "message_update" && Object(event).type === kind;
}

/** Tools that ran. OMP also reports calls that it drops, and marks their results as not executed. */
export function toolsRun(frames: RpcFrame[]): string[] {
  const dropped = frames
    .filter(({ result }) => (result as { details?: { executed?: boolean } })?.details?.executed === false)
    .map(({ toolCallId }) => toolCallId);
  return frames
    .filter(({ type, toolCallId }) => type === "tool_execution_start" && !dropped.includes(toolCallId))
    .map(({ toolName }) => String(toolName))
    .sort();
}

/** What the user was told while OMP wrote these frames. */
export const notices = (frames: RpcFrame[]): string[] =>
  frames.filter(({ method }) => method === "notify").map(({ message }) => String(message));

/**
 * A call of OMP's edit tool, which has a grammar. It adds a line after "first" in note.txt, and running it
 * twice would add the line twice.
 */
export function edit(bench: Bench, id: string, native: boolean, line: string): ToolCall {
  bench.labels.name(id, id);
  const input = ["@@:open note.txt", "@@:find", "first", "@@:after", line].join("\n");
  return { id, name: "edit", ...(native ? { input } : { arguments: { input } }) };
}

/** Call tools by the names they were offered under. With Messages, OMP puts a "_" in front of them. */
export function asOffered(reply: Reply, { body }: IncomingCall): Reply {
  const offered = (body.tools ?? []).map((tool: { name?: string }) => tool.name);
  const tools = reply.tools?.map((tool) =>
    offered.includes(`_${tool.name}`) ? { ...tool, name: `_${tool.name}` } : tool,
  );
  return { ...reply, tools };
}

/** Calls and results of the conversation in a request, in order. */
export const calls = ({ body }: Pick<MessageFacts, "body">): string[] =>
  (body?.turns ?? []).flatMap(({ kind, call }) => (call ? [`${kind} ${call}`] : []));

/** How a request offers a tool with a grammar and one without. */
export const formats = ({ body }: Pick<MessageFacts, "body">): Record<string, string> =>
  Object.fromEntries(
    (body?.tools ?? []).flatMap(({ type, name }) =>
      name === "edit" || name === "read" ? [[name, type]] : [],
    ),
  );

/** Calls and results of the conversation in every request, in order. */
export const history = ({ requests }: Pick<Bench["proxy"], "requests">) => requests.map(calls);

/** Run a command of the extension and return what it told the user, one text for each notice. The result comes last. */
export const command = async (rpc: RpcSession, text: string) => notices((await rpc.prompt(text)).frames);

/** What `/cpa status` says about each subject, by its label and in the order shown. A line without a label is one itself. */
export async function statusOf(rpc: RpcSession): Promise<Record<string, string>> {
  const [text = ""] = await command(rpc, "/cpa status");
  const lines = text.split("\n").map((line) => line.split(/: (.*)/s, 2));
  return Object.fromEntries(lines.map(([label = "", state = ""]) => [label, state]));
}

/** Change the address to that of the port `team`, and the key to the second one. */
export async function moveToTeam(rpc: RpcSession, bench: Bench) {
  rpc.onDialog(WHICH_KEY, { value: NEW });
  rpc.onDialog(KEY_QUESTION, { value: bench.keys.secondary });
  return command(rpc, `/cpa url ${bench.proxy.url("team")}`);
}
