// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { desktopChannels } from "@versionstead/contracts/desktop";

const built = (file) => readFile(new URL(`../dist/${file}`, import.meta.url), "utf8");

test("the preload uses exactly the contract's channels and main names none of its own", async () => {
  // A sandboxed preload cannot load workspace modules, so it keeps the channel strings as literals.
  const preload = new Set((await built("preload.cjs")).match(/"versionstead:[a-z-]+"/g));
  assert.deepEqual(
    [...preload].map((literal) => JSON.parse(literal)).sort(),
    Object.values(desktopChannels).sort(),
  );
  // Protocol checks ("versionstead:") and app URLs ("versionstead://") are not channels.
  assert.doesNotMatch(await built("main.js"), /["'`]versionstead:[a-z]/);
});

test("main registers a handler or sender for every channel", async () => {
  const main = await built("main.js");
  for (const key of Object.keys(desktopChannels))
    assert.match(
      main,
      new RegExp(`desktopChannels\\.${key}\\b`),
      `main.js never uses desktopChannels.${key}`,
    );
});
