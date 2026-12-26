import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { manifests, withVersion } from "./set-version.mjs";

test("the version of a manifest is replaced and nothing else in it changes", () => {
  const text = `{\n  "name": "x",\n  "version": "0.4.21",\n  "dependencies": {\n    "y": { "version": "1.0.0" }\n  }\n}\n`;
  assert.equal(withVersion(text, "0.5.0"), text.replace("0.4.21", "0.5.0"));
  assert.equal(withVersion(text, "1.0.0-beta.1"), text.replace("0.4.21", "1.0.0-beta.1"));
  for (const wrong of ["v0.5.0", "0.5", "0.5.0 ", "latest", ""])
    assert.throws(() => withVersion(text, wrong), /like 1\.2\.3/);
  assert.throws(() => withVersion(`{\n  "name": "x"\n}\n`, "0.5.0"), /no version/);
});

test("the script knows every manifest that must carry the release's version", () => {
  // dist:win and dist:linux refuse a release unless these five agree.
  assert.equal(manifests.length, 5);
  const versions = manifests.map(
    (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).version,
  );
  assert.deepEqual(versions, Array(5).fill(versions[0]));
  for (const file of manifests) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.equal(JSON.parse(withVersion(text, "9.9.9")).version, "9.9.9", file);
  }
});
