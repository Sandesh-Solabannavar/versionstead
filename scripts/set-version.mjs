#!/usr/bin/env node
// Sets the one version that all five workspace manifests carry:
//   node scripts/set-version.mjs 0.4.22
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const manifests = [
  "package.json",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
];

/** The manifest's text with its own version replaced; everything else stays as it is. */
export function withVersion(text, version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error("Give a version like 1.2.3 or 1.2.3-beta.1.");
  // The manifest's own field is the one indented once; a dependency's sits deeper.
  const field = /^( {2}"version": ")[^"]*"/m;
  if (!field.test(text)) throw new Error("The manifest has no version field.");
  return text.replace(field, `$1${version}"`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const version = process.argv[2] ?? "";
    for (const file of manifests) {
      const url = new URL(`../${file}`, import.meta.url);
      await writeFile(url, withVersion(await readFile(url, "utf8"), version));
    }
    console.log(`All ${manifests.length} manifests are at ${version}.`);
  } catch (error) {
    console.error(`set-version: ${error instanceof Error ? error.message : "failed."}`);
    process.exitCode = 1;
  }
}
