import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { Connection } from "../connection/current.ts";
import { guardedFetch, type Permit } from "../http/guarded-fetch.ts";
import { classify, type Outcome } from "../http/outcomes.ts";
import { PROVIDER_ID } from "../identity.ts";
import { Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";

const TIMEOUT_SECONDS = 10;

/** One row of the enhanced catalog as CLIProxyAPI sent it. Fields are checked where they are used. */
export type CatalogModel = Readonly<Record<string, unknown>>;

/** Everything one refresh reads from CLIProxyAPI. */
export interface Catalogs {
  /** ISO time of the request. */
  fetchedAt: string;
  /** Decides which models are visible and what they can do. */
  enhanced: CatalogModel[];
  /** Says who owns which model. Only present, and only requested, while routing by owner is on. */
  ownership?: CatalogModel[];
}

class CatalogRefusal extends Refusal {
  constructor(
    readonly outcome: Outcome,
    message: string,
  ) {
    super(message);
  }
}

/** Only the list of owners is missing, which is needed for routing by owner. */
export class OwnersMissing extends Refusal {
  constructor(readonly reason: string) {
    super(catalogText.noOwners(reason));
  }
}

export const isKeyRejection = (error: unknown) =>
  error instanceof CatalogRefusal && error.outcome === "key-rejected";
export const isNotFound = (error: unknown) =>
  error instanceof CatalogRefusal && error.outcome === "not-found";

/** Request the catalogs that the routing mode needs. Throws a Refusal unless all of them are complete. */
export async function fetchCatalogs(
  { root, mode }: Pick<Connection, "root" | "mode">,
  key: string,
  permit: Permit,
  signal?: AbortSignal,
): Promise<Catalogs> {
  const fetchedAt = new Date().toISOString();
  if (mode === "default") {
    const enhanced = await enhancedCatalog(root, (path) => requestList(root, path, key, permit, signal));
    return { fetchedAt, enhanced };
  }
  const stop = new AbortController();
  const pending = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const request = (path: string) => requestList(root, path, key, permit, pending);
  // Both lists normally succeed together. A partial list would leave us guessing which models to suspend.
  // Only a key rejection is conclusive on its own. Defer other failures until both requests have answered.
  const defer = (error: unknown) => {
    if (isKeyRejection(error)) {
      stop.abort();
      throw error;
    }
  };
  const enhanced = enhancedCatalog(root, request);
  const ownership = ownershipCatalog(root, request);
  await Promise.all([enhanced.catch(defer), ownership.catch(defer)]);
  return { fetchedAt, enhanced: await enhanced, ownership: await ownership };
}

type RequestList = (path: string) => Promise<Record<string, unknown>>;

async function enhancedCatalog(root: string, request: RequestList): Promise<CatalogModel[]> {
  const { models, data } = await request("/v1/models?client_version=pi");
  if (Array.isArray(models)) return models.filter(isObject);
  throw new Refusal(Array.isArray(data) ? catalogText.plainList(root) : catalogText.notCatalog(root));
}

async function ownershipCatalog(root: string, request: RequestList): Promise<CatalogModel[]> {
  try {
    const { data } = await request("/v1/models");
    if (Array.isArray(data)) return data.filter(isObject);
    throw new Refusal(catalogText.notCatalog(root));
  } catch (error) {
    if (!(error instanceof Refusal) || isKeyRejection(error)) throw error;
    // Without its outcome, because a missing list of owners does not mean that the address is wrong.
    throw new OwnersMissing(error.message);
  }
}

async function requestList(
  root: string,
  path: string,
  key: string,
  permit: Permit,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  // OMP builds its fetch for a model, but reads only the provider here, to find proxy settings.
  const model = { provider: PROVIDER_ID, api: "openai-responses", baseUrl: root } as Model<Api>;
  const send = guardedFetch(transportFetch(model, undefined), permit, key);
  const timeout = AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
  let status: number;
  let body: string;
  try {
    const response = await send(root + path, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    ({ status } = response);
    body = await response.text();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Refusal) throw error;
    throw new Refusal(
      timeout.aborted ? catalogText.tooSlow(root, TIMEOUT_SECONDS) : unreachable(root, error),
    );
  }
  if (status < 200 || status > 299) {
    const outcome = classify({ status, body });
    throw new CatalogRefusal(outcome, explain[outcome](root, status));
  }
  try {
    const content = JSON.parse(body);
    if (isObject(content)) return content;
  } catch {}
  throw new Refusal(catalogText.notCatalog(root));
}

const explain: Record<Outcome, (root: string, status: number) => string> = {
  "key-rejected": catalogText.keyRejected,
  denied: catalogText.denied,
  redirected: catalogText.redirected,
  "not-found": catalogText.notFound,
  failed: catalogText.failed,
};

function unreachable(root: string, error: unknown): string {
  const { code, message } = error as { code?: unknown; message?: string };
  const detail = typeof code === "string" ? code : (message ?? String(error));
  // OpenSSL names its certificate errors without a common prefix.
  return /CERT|SELF_SIGNED|SIGNATURE|ISSUER/.test(detail)
    ? catalogText.untrusted(root, detail)
    : catalogText.unreachable(root, detail);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
