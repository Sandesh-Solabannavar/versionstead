import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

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
