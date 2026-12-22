import assert from "node:assert/strict";
import test from "node:test";
import { noteText, releaseNoteBlocks, releaseSummary } from "./release-notes.ts";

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

const text = (value: string) => [{ kind: "text", text: value }];
const generated = (...titles: string[]) =>
  [
    "## Installing on Windows",
    "",
    "Choose **More info → Run anyway**.",
    "",
    "## What's Changed",
    ...titles.map(
      (title, index) =>
        `* ${title} by @some-one[bot] in https://github.com/Sandesh-Solabannavar/versionstead/pull/${index}`,
    ),
    "",
    "## New Contributors",
    "* @some-one made their first contribution in https://github.com/Sandesh-Solabannavar/versionstead/pull/1",
    "",
    "**Full Changelog**: https://github.com/Sandesh-Solabannavar/versionstead/compare/v0.4.0...v0.4.1",
  ].join("\r\n");

test("the release summary says what changed for the user, without prefixes, authors or links", () => {
  const summary = releaseSummary(
    generated(
      "fix(web): keep the close button clear",
      "feat: find and update vendor-installed AI coding CLIs",
      "chore(release): 0.4.1",
      "build(deps): bump vite from 1.0.0 to 1.0.1",
      "chore!: drop Windows 10",
      "Update the tray: new menu",
    ),
  );
  assert.deepEqual(summary.groups, [
    { title: "Breaking changes", items: [text("Drop Windows 10")] },
    { title: "New", items: [text("Find and update vendor-installed AI coding CLIs")] },
    { title: "Fixed", items: [text("Keep the close button clear")] },
    { title: "Other changes", items: [text("Update the tray: new menu")] },
  ]);
  assert.deepEqual(summary.written, []);
  assert.deepEqual(summary.install[0], { kind: "heading", text: text("Installing on Windows") });
  assert.equal(summary.install.length, 2);
});

test("the install steps of every platform stay out of what changed", () => {
  const linux = "## Installing on Linux (x64)\n\n- **.deb**: install it.\n\nMore steps.\n\n";
  const summary = releaseSummary(
    generated("fix: one").replace("## What's Changed", `${linux}## What's Changed`),
  );
  assert.deepEqual(summary.written, []);
  assert.deepEqual(
    summary.install.filter((block) => block.kind === "heading").map((block) => block.text),
    [text("Installing on Windows"), text("Installing on Linux (x64)")],
  );
  assert.equal(summary.install.length, 5);
});

test("the release summary keeps sections written by hand, and a maintenance release has no groups", () => {
  const summary = releaseSummary(
    `Intro.\n\n## Highlights\n- One\n\n${generated("ci: pin actions")}`,
  );
  assert.deepEqual(summary.groups, []);
  assert.deepEqual(summary.written, [
    { kind: "paragraph", text: text("Intro.") },
    { kind: "heading", text: text("Highlights") },
    { kind: "list", items: [text("One")] },
  ]);
});
