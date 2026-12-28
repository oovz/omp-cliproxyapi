import { randomBytes } from "node:crypto";
import { CPA_VERSION, type Cpa, type CpaVersion, startCpa } from "./cpa.ts";
import { type ObservingProxy, type ProxyPort, startProxy } from "./proxy.ts";
import { Labels, type Probe, Recorder } from "./record.ts";
import { type Protocol, startUpstream, type Upstream } from "./upstream.ts";
import { chatProtocol } from "./upstream-chat.ts";
import { claudeProtocol } from "./upstream-claude.ts";
import { codexProtocol } from "./upstream-codex.ts";
import { geminiProtocol } from "./upstream-gemini.ts";

/** Model entry of a CLIProxyAPI channel. Further fields, such as `thinking`, are passed on unchanged. */
export interface ChannelModel {
  /** Model name sent upstream. */
  name: string;
  /** Identifier clients see. */
  alias: string;
  [field: string]: unknown;
}

export interface Channel {
  kind: ChannelKind;
  models: ChannelModel[];
  /** Name of a Chat channel, which CLIProxyAPI also reports as `owned_by`. Other kinds have a fixed owner. */
  name?: string;
  /** Further channel fields, such as `websockets` or `prefix`, passed on unchanged. */
  settings?: Record<string, unknown>;
}

interface ChannelType {
  protocol: Protocol;
  /** Section of the CLIProxyAPI configuration. This layout is read by every supported version. */
  section: string;
  entry(channel: Channel, url: string, key: string): Record<string, unknown>;
}

/** One mock upstream and one configuration section per channel kind. */
const CHANNELS = {
  codex: {
    protocol: codexProtocol,
    section: "codex-api-key",
    entry: (_channel, url, key) => ({ "api-key": key, "base-url": url }),
  },
  chat: {
    protocol: chatProtocol,
    section: "openai-compatibility",
    entry: (channel, url, key) => ({
      name: channel.name ?? "bench-chat",
      "base-url": url,
      "api-key-entries": [{ "api-key": key }],
    }),
  },
  claude: {
    protocol: claudeProtocol,
    section: "claude-api-key",
    // Otherwise CLIProxyAPI puts instructions of its own in front of those of a client it does not know.
    entry: (_channel, url, key) => ({ "api-key": key, "base-url": url, cloak: { mode: "never" } }),
  },
  gemini: {
    protocol: geminiProtocol,
    section: "gemini-api-key",
    entry: (_channel, url, key) => ({ "api-key": key, "base-url": url }),
  },
} satisfies Record<string, ChannelType>;

export type ChannelKind = keyof typeof CHANNELS;
const KINDS = Object.keys(CHANNELS) as ChannelKind[];

export interface BenchOptions {
  version?: CpaVersion;
  channels?: Channel[];
  ports?: ProxyPort[];
  /** Top-level CLIProxyAPI settings that replace the defaults below. */
  config?: Record<string, unknown>;
  probe?: Probe;
}

export interface Bench extends AsyncDisposable {
  cpa: Cpa;
  proxy: ObservingProxy;
  upstreams: Record<ChannelKind, Upstream>;
  keys: {
    /** Accepted by CLIProxyAPI. */
    primary: string;
    /** Also accepted, for changing keys. */
    secondary: string;
    /** Well-formed but not accepted. */
    rejected: string;
  };
  labels: Labels;
  /** Everything recorded so far, free of keys and content. */
  evidence(): unknown;
  /** Forget records, injections and scripted replies, so that one bench can serve several cases. */
  reset(): void;
}

export const DEFAULT_CHANNELS: Channel[] = [
  { kind: "codex", models: [{ name: "gpt-6.1-sol", alias: "acme/coder" }] },
  { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: "acme/writer" }] },
];

export const DEFAULT_PORTS: ProxyPort[] = [
  { name: "main", mount: "" },
  { name: "team", mount: "/team/v1" },
];

/**
 * Starts mock upstreams, a real CLIProxyAPI in front of them and an observing proxy in front of that.
 * Use it with `await using`. If starting fails halfway, everything already started is stopped again.
 */
export async function startBench(options: BenchOptions = {}): Promise<Bench> {
  const { version = CPA_VERSION, channels = DEFAULT_CHANNELS, ports = DEFAULT_PORTS } = options;
  const labels = new Labels();
  const recorder = new Recorder(labels, options.probe);
  const invent = (label: string) => {
    const key = `sk-bench-${randomBytes(16).toString("hex")}`;
    labels.name(key, label);
    return key;
  };
  const keys = {
    primary: invent("primary"),
    secondary: invent("secondary"),
    rejected: invent("rejected"),
  };

  await using started = new AsyncDisposableStack();
  const upstreams = {} as Record<ChannelKind, Upstream>;
  const sections: Record<string, unknown[]> = {};
  for (const kind of KINDS) {
    const { protocol, section, entry } = CHANNELS[kind];
    const upstream = started.use(await startUpstream(protocol, recorder));
    upstreams[kind] = upstream;
    sections[section] = channels
      .filter((channel) => channel.kind === kind)
      .map((channel) => {
        // CLIProxyAPI 7.1.3 merges channels that share a key and address, so each gets its own key.
        const key = invent(`channel:${channel.name ?? kind}`);
        return { ...entry(channel, upstream.url, key), models: channel.models, ...channel.settings };
      });
  }
  const cpa = started.use(
    await startCpa({
      version,
      key: keys.primary,
      models: channels.flatMap((channel) => channel.models.map((model) => model.alias)),
      config: {
        "api-keys": [keys.primary, keys.secondary],
        "remote-management": { "disable-control-panel": true },
        // One client request must stay one upstream request, also right after a failed one.
        "request-retry": 0,
        "disable-cooling": true,
        ...sections,
        ...options.config,
      },
    }),
  );
  const proxy = started.use(await startProxy(cpa.url, ports, recorder));
  const running = started.move();

  return {
    cpa,
    proxy,
    upstreams,
    keys,
    labels,
    evidence: () =>
      structuredClone({
        cpa: version,
        platform: `${process.platform}-${process.arch}`,
        proxy: proxy.requests,
        injections: proxy.injections,
        upstreams: Object.fromEntries(KINDS.map((kind) => [kind, upstreams[kind].requests])),
      }),
    reset() {
      proxy.reset();
      for (const kind of KINDS) upstreams[kind].reset();
    },
    [Symbol.asyncDispose]: () => running.disposeAsync(),
  };
}
