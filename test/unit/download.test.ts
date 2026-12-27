import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedDownload } from "../drivers/download.ts";

// echo -n hello | sha256sum
const HELLO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

let cache: string;
let served = 0;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), "omp-cpa-download-"));
  process.env.OMP_CLIPROXYAPI_TEST_CACHE = cache;
  served = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      served++;
      return new Response("hello");
    },
  });
});

afterEach(async () => {
  delete process.env.OMP_CLIPROXYAPI_TEST_CACHE;
  await server.stop(true);
  await rm(cache, { recursive: true, force: true });
});

test("a verified download is reused, and a damaged copy is replaced", async () => {
  const pin = { url: `${server.url}file`, sha256: HELLO, file: "v1/file" };
  const path = await pinnedDownload(pin);
  await pinnedDownload(pin);
  expect(served).toBe(1);

  await writeFile(path, "tampered");
  expect(await Bun.file(await pinnedDownload(pin)).text()).toBe("hello");
  expect(served).toBe(2);
});

test("a download with the wrong digest is rejected and leaves nothing behind", async () => {
  const pin = { url: `${server.url}file`, sha256: "0".repeat(64), file: "v1/file" };
  await expect(pinnedDownload(pin)).rejects.toThrow("Digest mismatch");
  expect(await readdir(join(cache, "v1"))).toEqual([]);
});
