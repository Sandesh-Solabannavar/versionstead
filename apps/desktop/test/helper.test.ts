import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url));

test("the native desktop's helper answers by id, checks commands and ends with its input", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "versionstead-helper-"));
  const env = { ...process.env, VERSIONSTEAD_DATA_DIR: data };
  const mock = spawn(process.execPath, [path("../../gpui/fixtures/mock-coordinator.mjs"), data]);
  t.after(async () => {
    mock.kill();
    await rm(data, { recursive: true, force: true });
  });
  await once(mock.stdout, "data");
  const helper = spawn(process.execPath, [path("../dist/helper.js")], { env });
  const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
  const ask = async (id: number, op: string, input: unknown = null) => {
    helper.stdin.write(`${JSON.stringify({ id, op, input })}\n`);
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    assert.equal(reply.active, false);
    return reply;
  };
  assert.deepEqual((await ask(1, "tool-status")).value, { runs: [], batch: null });
  // The mock answers as a running coordinator, so none is started.
  assert.equal((await ask(2, "ensure")).value, true);
  assert.match((await ask(3, "toString")).error, /Unknown request/);
  const changed = { projectId: "storefront", actionId: "dev", expectedCommand: "rm -rf ." };
  assert.match((await ask(4, "action-run", changed)).error, /This command changed/);
  assert.match((await ask(5, "action-status", "../x")).error, /Invalid command identifier/);
  helper.stdin.end();
  assert.equal((await once(helper, "exit"))[0], 0);
});
