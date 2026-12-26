import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = ["--experimental-strip-types", fileURLToPath(new URL("../cli.ts", import.meta.url))];

function run(args: string[], input?: string, status = 0) {
  const result = spawnSync(process.execPath, [...cli, ...args], { input, encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, status, result.stderr || String(result.error));
  if (status === 0) return JSON.parse(result.stdout);
  assert.equal(result.stdout, "");
  return result.stderr;
}

test("CLI keeps its pinned identity and refuses to silently replace a missing key", async t => {
  const dir = await mkdtemp(join(tmpdir(), "collab-id-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { id } = run(["init", dir]);
  assert.match(id, /^[A-Za-z0-9_-]{59}$/);
  assert.deepEqual(run(["init", dir]), { id });
  const path = join(dir, "node.pem");
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  const pin = join(dir, "node.id");
  assert.equal((await readFile(pin, "utf8")).trim(), id);
  await writeFile(pin, "");
  assert.match(run(["init", dir], undefined, 1), /INVALID_IDENTITY/);
  await writeFile(pin, id);
  await rm(path);
  assert.match(run(["init", dir], undefined, 1), /IDENTITY_REQUIRED/);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("CLI serves signed requests from stdin and files, enforces input limits, and exits cleanly", async t => {
  const dir = await mkdtemp(join(tmpdir(), "collab-serve-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { id } = run(["init", dir]);
  const node = spawn(process.execPath, [...cli, "serve", dir, "--port", "0"], {
    timeout: 30_000, killSignal: "SIGKILL",
  });
  const exited = once(node, "exit");
  try {
    const ready = await Promise.race([
      once(node.stdout, "data"),
      exited.then(() => { throw new Error("Coordinator exited before startup"); }),
    ]);
    const info = JSON.parse(ready[0]);
    assert.equal(info.id, id);
    assert.match(info.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const args = ["call", dir, info.origin, id];
    const input = JSON.stringify({ op: "peers" });
    const output = run(args, input);
    assert.deepEqual(output, { peers: [] });
    const path = join(dir, "peers.json");
    await writeFile(path, input);
    assert.deepEqual(run([...args, path]), output);
    assert.match(run([...args, "-"], "x".repeat(64 * 1024), 1), /REQUEST_TOO_LARGE/);
    assert.doesNotMatch(run(args, "sensitive-input", 1), /sensitive-input/);
  } finally {
    node.kill("SIGTERM");
    const [code] = await exited;
    if (process.platform !== "win32") assert.equal(code, 0);
  }
});
