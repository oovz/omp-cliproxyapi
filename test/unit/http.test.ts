import { expect, test } from "bun:test";
import { requireConnection } from "../../src/connection/current.ts";
import { candidateOnly, guardedFetch, sameConnection } from "../../src/http/guarded-fetch.ts";
import { classify } from "../../src/http/outcomes.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { CONFIG, KEY, OTHER_KEY, useEmptyProfile } from "./support.ts";

const profile = useEmptyProfile();
const ROOT = "http://host:8317/team";

function bind(root: string, key = KEY) {
  profile.write(CONFIG, { baseUrl: root, binding: createBinding(root, key) });
}

/** A guarded fetch over one that only records. */
function recorder(permit: Parameters<typeof guardedFetch>[1]) {
  const sent: { url: string; redirect?: string }[] = [];
  const send = guardedFetch(
    async (input, init) => {
      sent.push({ url: input instanceof Request ? input.url : String(input), redirect: init?.redirect });
      return new Response(null, { status: 307, headers: { location: "http://elsewhere/" } });
    },
    permit,
    KEY,
  );
  return { sent, send };
}

test("a request with the confirmed key below the address goes out and reports a redirect unfollowed", async () => {
  bind(ROOT);
  const { sent, send } = recorder(sameConnection(requireConnection(KEY)));
  const response = await send(`${ROOT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } });
  expect(response.status).toBe(307);
  expect(sent).toEqual([{ url: `${ROOT}/v1/models`, redirect: "manual" }]);
});

test.each(["Authorization", "X-Api-Key", "x-goog-api-key", "cf-aig-authorization"])(
  "another key in %s is stopped, even next to the confirmed one",
  async (header) => {
    bind(ROOT);
    const { sent, send } = recorder(sameConnection(requireConnection(KEY)));
    const headers = { authorization: `Bearer ${KEY}`, "x-api-key": KEY, [header.toLowerCase()]: OTHER_KEY };
    await expect(send(`${ROOT}/v1/models`, { headers })).rejects.toThrow("not confirmed");
    await expect(send(new Request(`${ROOT}/v1/models`, { headers }))).rejects.toThrow("not confirmed");
    expect(sent).toEqual([]);
  },
);

test.each([
  "http://host:8317/v1/models",
  "http://host:8317/teammate/v1/models",
  "http://host:8317/team/../v1/models",
  "http://host:8317/team/%2e%2e/v1/models",
  "http://host:8318/team/v1/models",
  "https://host:8317/team/v1/models",
  "http://other:8317/team/v1/models",
])("the confirmed key does not go to %s", async (url) => {
  bind(ROOT);
  const headers = { authorization: `Bearer ${KEY}` };
  for (const permit of [sameConnection(requireConnection(KEY)), candidateOnly(ROOT, KEY)]) {
    const { sent, send } = recorder(permit);
    await expect(send(url, { headers })).rejects.toThrow("outside the CLIProxyAPI connection");
    expect(sent).toEqual([]);
  }
});

test("after a change, a late request of the old operation goes neither to the old address nor the new one", async () => {
  bind(`${ROOT}/sub`);
  const { sent, send } = recorder(sameConnection(requireConnection(KEY)));
  bind(ROOT);
  const headers = { authorization: `Bearer ${KEY}` };
  for (const url of [`${ROOT}/sub/v1/models`, `${ROOT}/v1/models`]) {
    await expect(send(url, { headers })).rejects.toThrow("changed during this request");
  }
  expect(sent).toEqual([]);
});

test("a key in another header or a URL still forbids following a redirect", async () => {
  const key = "sample/+?code";
  bind(ROOT, key);
  let calls = 0;
  const guarded = guardedFetch(
    async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      calls++;
      return new Response(null, { status: 302 });
    },
    sameConnection(requireConnection(key)),
    key,
  );
  await guarded(`${ROOT}/messages`, { headers: { "x-new-key": key } });
  await guarded(`${ROOT}/messages?token=${encodeURIComponent(key)}`);
  expect(calls).toBe(2);
});

test("a request without a key may go anywhere, unchanged", async () => {
  const { sent, send } = recorder(() => {
    throw new Error("asked about a request without a key");
  });
  await send("https://elsewhere/", { method: "HEAD" });
  expect(sent).toEqual([{ url: "https://elsewhere/", redirect: undefined }]);
});

test("while an address is being checked, only the entered key can be sent", async () => {
  const { sent, send } = recorder(candidateOnly(ROOT, KEY));
  await expect(
    send(`${ROOT}/v1/models`, { headers: { authorization: `Bearer ${OTHER_KEY}` } }),
  ).rejects.toThrow();
  expect(sent).toEqual([]);
});

test.each([
  [401, '{"error":"Invalid API key"}', "key-rejected"],
  [401, ' { "error": "Missing API key" }\n', "key-rejected"],
  [401, '{"error":{"message":"Invalid API key"}}', "denied"],
  [401, '{"error":"Invalid API key","code":1}', "denied"],
  [401, "Invalid API key", "denied"],
  [401, "", "denied"],
  [403, '{"error":"Invalid API key"}', "denied"],
  [301, "", "redirected"],
  [308, "", "redirected"],
  [404, "", "not-found"],
  [408, "", "failed"],
  [418, "", "failed"],
  [429, "", "failed"],
  [503, "", "failed"],
  [529, "", "failed"],
  [599, "", "failed"],
  [500, '{"error":"Invalid API key"}', "failed"],
] as const)("HTTP %i with %j means %s", (status, body, outcome) => {
  expect(classify({ status, body })).toBe(outcome);
});
