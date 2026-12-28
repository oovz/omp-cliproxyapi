import { discoverAuthStorage, type ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { addressCandidates } from "../connection/address.ts";
import { beginConnecting, connect, describeConnected } from "../connection/connect.ts";
import type { AuthStorage } from "../connection/current.ts";
import { parseKey } from "../connection/key.ts";
import { Refusal } from "../refusal.ts";
import { currentSession } from "../sessions.ts";
import { connectionText } from "../text/connection.ts";

type LoginCallbacks = Parameters<NonNullable<ProviderConfig["oauth"]>["login"]>[0];

/** `/login` in a session, and `omp login`, which has no session and shows what is typed. */
export async function login(callbacks: LoginCallbacks): Promise<string> {
  try {
    return await signInWithStorage(callbacks);
  } catch (error) {
    // OMP only shows this error and decides nothing from it, so it can contain all details.
    throw error instanceof Refusal ? new Refusal(error.notice) : error;
  }
}

async function signInWithStorage(callbacks: LoginCallbacks): Promise<string> {
  const session = currentSession();
  if (session) return signIn(callbacks, session.modelRegistry.authStorage, true);
  const storage = await discoverAuthStorage();
  try {
    return await signIn(callbacks, storage, false);
  } finally {
    storage.close();
  }
}

async function signIn(
  { onPrompt, onProgress, signal }: LoginCallbacks,
  storage: AuthStorage,
  hidesInput: boolean,
): Promise<string> {
  const from = beginConnecting(storage);
  const address = await onPrompt({ message: connectionText.addressPrompt(from.baseUrl), allowEmpty: true });
  const candidates = addressCandidates(address, from.baseUrl);
  const entered = candidates.at(-1) ?? from.baseUrl;

  const message = hidesInput ? connectionText.keyPrompt(entered) : connectionText.visibleKeyPrompt(entered);
  const key = parseKey(await onPrompt({ message, secret: true }));

  onProgress?.(connectionText.checking(entered));
  await connect({
    ...{ from, candidates, key, storage, signal },
    // OMP reports success even if the refresh after the sign-in fails, so the result is shown here.
    report(result, { root }) {
      const text = describeConnected(root, result);
      const session = currentSession();
      if (session?.hasUI) session.ui.notify(text, "error" in result ? "warning" : "info");
      else onProgress?.(text);
    },
  });
  return key;
}
