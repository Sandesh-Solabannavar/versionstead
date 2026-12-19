// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandOnLaunch, readCommandWanted, saveCommandWanted } from "../dist/command-item.js";

test("the command is installed on a fresh first launch and whenever it is wanted but missing", () => {
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: true, status: "absent" }), {
    install: true,
    wanted: true,
  });
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: false, status: "absent" }), {
    install: false,
    wanted: null,
  });
  assert.deepEqual(commandOnLaunch({ wanted: true, firstLaunch: false, status: "absent" }), {
    install: true,
    wanted: true,
  });
  // Removal sticks; another copy's launcher or a foreign file is never replaced at launch.
  assert.deepEqual(commandOnLaunch({ wanted: false, firstLaunch: false, status: "absent" }), {
    install: false,
    wanted: false,
  });
  assert.deepEqual(commandOnLaunch({ wanted: false, firstLaunch: true, status: "absent" }), {
    install: false,
    wanted: false,
  });
  assert.deepEqual(commandOnLaunch({ wanted: true, firstLaunch: false, status: "this" }), {
    install: false,
    wanted: true,
  });
  assert.deepEqual(commandOnLaunch({ wanted: true, firstLaunch: false, status: "other" }), {
    install: false,
    wanted: true,
  });
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: true, status: "foreign" }), {
    install: false,
    wanted: null,
  });
});

test("the choice round-trips and a corrupt file reads as undecided", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "vs-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(await readCommandWanted(directory), null);
  await saveCommandWanted(directory, true);
  assert.equal(await readCommandWanted(directory), true);
  await saveCommandWanted(directory, false);
  assert.equal(await readCommandWanted(directory), false);
  await writeFile(join(directory, "command.json"), "{");
  assert.equal(await readCommandWanted(directory), null);
  await writeFile(join(directory, "command.json"), '{"wanted":"yes"}');
  assert.equal(await readCommandWanted(directory), null);
});
