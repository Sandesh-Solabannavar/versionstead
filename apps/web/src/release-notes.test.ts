import assert from "node:assert/strict";
import test from "node:test";
import { noteText, releaseNoteBlocks } from "./release-notes.ts";

test("release notes read as headings, lists and paragraphs, as the v0.2.0 notes are written", () => {
  const notes = [
    "## Installing on Windows",
    "",
    "The installer is not code-signed yet. Choose **More info → Run anyway**.",
    "It installs for your user only.",
    "",
    "SHA-256 of `Versionstead-Setup-0.2.0.exe`: `ca5f7afc`",
    "<!-- Release notes generated using configuration in .github/release.yml -->",
    "## What's Changed",
    "* fix(server): read Bun text lockfile v2 and v3 by @someone in https://github.com/Sandesh-Solabannavar/versionstead/pull/25",
    "* chore(release): 0.2.0 in https://github.com/Sandesh-Solabannavar/versionstead/pull/26",
    "",
    "**Full Changelog**: https://github.com/Sandesh-Solabannavar/versionstead/compare/v0.1.0...v0.2.0",
  ].join("\r\n");
  assert.deepEqual(releaseNoteBlocks(notes), [
    { kind: "heading", text: [{ kind: "text", text: "Installing on Windows" }] },
    {
      kind: "paragraph",
      text: [
        { kind: "text", text: "The installer is not code-signed yet. Choose " },
        { kind: "strong", text: "More info → Run anyway" },
        { kind: "text", text: ". It installs for your user only." },
      ],
    },
    {
      kind: "paragraph",
      text: [
        { kind: "text", text: "SHA-256 of " },
        { kind: "code", text: "Versionstead-Setup-0.2.0.exe" },
        { kind: "text", text: ": " },
        { kind: "code", text: "ca5f7afc" },
      ],
    },
    { kind: "heading", text: [{ kind: "text", text: "What's Changed" }] },
    {
      kind: "list",
      items: [
        [
          {
            kind: "text",
            text: "fix(server): read Bun text lockfile v2 and v3 by @someone in #25",
          },
        ],
        [{ kind: "text", text: "chore(release): 0.2.0 in #26" }],
      ],
    },
    {
      kind: "paragraph",
      text: [
        { kind: "strong", text: "Full Changelog" },
        {
          kind: "text",
          text: ": https://github.com/Sandesh-Solabannavar/versionstead/compare/v0.1.0...v0.2.0",
        },
      ],
    },
  ]);
});

test("markup in release notes stays text, and an unclosed marker is left as written", () => {
  assert.deepEqual(noteText("<img src=x onerror=alert(1)> **a"), [
    { kind: "text", text: "<img src=x onerror=alert(1)> **a" },
  ]);
  assert.deepEqual(noteText("https://github.com/other/repo/pull/3"), [
    { kind: "text", text: "https://github.com/other/repo/pull/3" },
  ]);
  assert.deepEqual(releaseNoteBlocks("- one\n- two\ntext"), [
    { kind: "list", items: [[{ kind: "text", text: "one" }], [{ kind: "text", text: "two" }]] },
    { kind: "paragraph", text: [{ kind: "text", text: "text" }] },
  ]);
});
