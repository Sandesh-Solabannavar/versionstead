import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the repository's address is written once, in the contracts", () => {
  const root = new URL("../", import.meta.url);
  const holders = ["apps/desktop/src", "apps/server/src", "apps/web/src", "packages/contracts/src"]
    .flatMap((folder) =>
      readdirSync(new URL(folder, root), { recursive: true, encoding: "utf8" }).map(
        (file) => `${folder}/${file.replaceAll("\\", "/")}`,
      ),
    )
    .filter((file) => /\.(?:ts|tsx|cts)$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => /Sandesh-Solabannavar/i.test(readFileSync(new URL(file, root), "utf8")));
  assert.deepEqual(holders, ["packages/contracts/src/application.ts"]);
});

test("the license in the manifest is the one in LICENSE, and the packages carry both", () => {
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.equal(JSON.parse(read("package.json")).license, "MIT");
  assert.match(read("LICENSE"), /^MIT License\n\nCopyright \(c\) \d{4} \S/);
  // The staged manifest's license is what the .deb's control file says; without it, "unknown".
  assert.match(read("scripts/dist.mjs"), /^ {2}"LICENSE",$/m);
  assert.match(read("scripts/dist.mjs"), /^ {10}license,$/m);
});

test("findings and scan under another Node exit 3, not the 1 that means a finding is open", () => {
  const run = (command: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"26.1.0"}})',
        fileURLToPath(new URL("versionstead.mjs", import.meta.url)),
        command,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
  for (const command of ["findings", "scan"]) {
    const result = run(command);
    assert.equal(result.status, 3, command);
    assert.match(result.stderr, /Node\.js 24/);
  }
  assert.equal(run("status").status, 1);
});
