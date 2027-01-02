// Loaded before every unit test. OMP's modules read settings and `.env` files of the profile as soon as they
// are imported, and that must never be the profile of the person who runs the tests.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-cpa-unit-")));
const agentDir = join(root, "home", ".omp", "agent");
mkdirSync(agentDir, { recursive: true });
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

for (const name of Object.keys(process.env)) {
  if (/^(OMP|PI|XDG|CLIPROXYAPI)_|_PROXY$/i.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: join(root, "home"),
  USERPROFILE: join(root, "home"),
  PI_CODING_AGENT_DIR: agentDir,
  OMP_CPA_UNIT_AGENT_DIR: agentDir,
  NO_PROXY: "127.0.0.1",
  OMP_AUTH_ENCRYPT: "false",
  BUN_ENV: "test",
});
