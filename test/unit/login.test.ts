import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync } from "node:fs";
import { dirname } from "node:path";
import { discoverModels } from "../../src/catalog/refresh.ts";
import { requireConnection } from "../../src/connection/current.ts";
import { login } from "../../src/provider/login.ts";
import {
  CONFIG,
  catalog,
  fakeStorage,
  KEY,
  OTHER_KEY,
  SNAPSHOT,
  serve,
  useEmptyProfile,
  useSession,
} from "./support.ts";

// The whole sign-in as OMP starts it, with everything the user is told. Only OMP's credential store is a stand-in.

const profile = useEmptyProfile();
/** What happens while OMP saves the key. */
let whileSaving: (key: string) => unknown = () => {};
const session = useSession(fakeStorage({ onSave: (key) => whileSaving(key) }).storage);

const thaw = () => {
  chmodSync(profile.path(CONFIG), 0o600);
  chmodSync(dirname(profile.path(CONFIG)), 0o700);
};
afterEach(() => {
  whileSaving = () => {};
  setSystemTime();
});

const signIn = (address: string, key = KEY, signal?: AbortSignal) =>
  login({
    onPrompt: async ({ secret }: { secret?: boolean }) => (secret ? key : address),
    signal,
  } as never);

/** From now on the settings file cannot be replaced. */
function freezeSettings() {
  if (process.platform === "win32") chmodSync(profile.path(CONFIG), 0o400);
  else chmodSync(dirname(profile.path(CONFIG)), 0o500);
}

/** Every answer lists one model that is named after the number of the request. */
const numbered = () => {
  let count = 0;
  return serve(() => catalog(`list-${++count}`));
};
const ids = (list: { id: string }[]) => list.map(({ id }) => id);
const listed = () => Object.keys(profile.json(SNAPSHOT).rows);

for (const [name, newKey] of [
  ["another key", OTHER_KEY],
  // Then the new settings fit the key that OMP still has, although the user was told that the change failed.
  ["the same key", KEY],
] as const) {
  test(`if neither the change nor the undo can be saved, both are reported and nothing is sent: ${name}`, async () => {
    await using cpa = numbered();
    await signIn(`${cpa.url}/old`);
    await discoverModels(KEY);
    const before = profile.read(CONFIG);
    const requests = cpa.requests.length;
    whileSaving = () => {
      expect(profile.json(CONFIG).baseUrl).toBe(`${cpa.url}/new`);
      freezeSettings();
      throw new Error("database is locked");
    };
    let error: Error | undefined;
    try {
      error = await signIn(`${cpa.url}/new`, newKey).catch((reason) => reason);
    } finally {
      thaw();
    }
    // The undo really failed.
    expect(profile.read(CONFIG)).not.toBe(before);
    expect(error?.message).toContain("database is locked");
    expect(error?.message).toContain("previous settings could not be put back");
    expect(error?.message).toContain("run /login");
    expect(error?.message).not.toContain("previous one is unchanged");
    expect(cpa.requests).toHaveLength(requests + 1);

    for (const key of new Set([KEY, newKey])) {
      expect(() => requireConnection(key)).toThrow("Run /login");
      await expect(discoverModels(key)).rejects.toThrow("Run /login");
    }
    expect(cpa.requests).toHaveLength(requests + 1);

    whileSaving = () => {};
    await signIn(`${cpa.url}/new`, newKey);
    expect(requireConnection(newKey).root).toBe(`${cpa.url}/new`);
  });
}

test("if the undo after a cancellation fails, a notice says so, because OMP hides errors after Escape", async () => {
  await using cpa = numbered();
  await signIn(`${cpa.url}/old`);
  await discoverModels(KEY);
  session.notices.length = 0;
  const cancel = new AbortController();
  whileSaving = () => {
    freezeSettings();
    cancel.abort();
    throw new Error("stopped");
  };
  try {
    await expect(signIn(`${cpa.url}/new`, OTHER_KEY, cancel.signal)).rejects.toThrow();
  } finally {
    thaw();
  }
  expect(session.notices).toEqual([expect.stringContaining("previous settings could not be put back")]);
});

test("a refresh that starts while the key is being saved uses the list of the sign-in", async () => {
  await using cpa = numbered();
  let early: ReturnType<typeof discoverModels> | undefined;
  whileSaving = (key) => {
    early = discoverModels(key);
  };
  const key = await signIn(cpa.url);
  const lists = await Promise.all([early ?? [], discoverModels(key)]);
  expect(lists.map(ids)).toEqual([["list-1"], ["list-1"]]);
  expect(cpa.requests).toHaveLength(1);
  const report = `Connected to ${cpa.url}. 1 model is available.`;
  expect(session.notices).toEqual([report]);

  // The next one is about the present again.
  expect(ids(await discoverModels(key))).toEqual(["list-2"]);
  expect(listed()).toEqual(["list-2"]);
  expect(session.notices).toEqual([report]);
});

test("a refresh that starts while a sign-in fails does not report a connection", async () => {
  await using cpa = numbered();
  let early: Promise<unknown> | undefined;
  whileSaving = (key) => {
    early = discoverModels(key).catch((error) => error.message);
    throw new Error("database is locked");
  };
  await expect(signIn(cpa.url)).rejects.toThrow("database is locked");
  expect(await early).toContain("discarded");
  expect(session.notices).toEqual([]);
  expect(profile.read(SNAPSHOT)).toBeUndefined();
});

test("the list of a sign-in never replaces a newer one of another process", async () => {
  await using cpa = numbered();
  const key = await signIn(cpa.url);
  const { digest } = profile.json(CONFIG).binding;
  const fetchedAt = new Date().toISOString();
  profile.write(SNAPSHOT, { digest, mode: "default", fetchedAt, rows: {} });
  expect(ids(await discoverModels(key))).toEqual(["list-2"]);
  expect(listed()).toEqual(["list-2"]);
  expect(session.notices).toEqual([`Connected to ${cpa.url}. 1 model is available.`]);
});

test("the list of a sign-in is forgotten if OMP does not refresh after it", async () => {
  await using cpa = numbered();
  const key = await signIn(cpa.url);
  setSystemTime(Date.now() + 60_000);
  expect(ids(await discoverModels(key))).toEqual(["list-2"]);
  expect(session.notices).toEqual([]);
});

test("a sign-in over damaged settings names the file, sends nothing and keeps it", async () => {
  await using cpa = numbered();
  await signIn(cpa.url);
  const saved = profile.json(CONFIG);
  const { binding } = saved;
  const damaged = JSON.stringify({
    ...saved,
    binding: { ...binding, digest: binding.digest.slice(0, 12) },
  });
  profile.write(CONFIG, damaged);
  const error: Error = await signIn(cpa.url).catch((reason) => reason);
  expect(error.message).toContain('"binding" has an invalid value');
  expect(error.message).toContain(profile.path(CONFIG));
  expect(profile.read(CONFIG)).toBe(damaged);
  expect(cpa.requests).toHaveLength(1);
});
