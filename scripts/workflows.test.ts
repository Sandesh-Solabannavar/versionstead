// Keeps the GitHub workflows' security settings from being dropped by a later edit.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = readdirSync(directory)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, lines: readFileSync(new URL(name, directory), "utf8").split(/\r?\n/) }));

const indent = (line) => line.length - line.trimStart().length;
// The lines of the YAML block that starts at `start`: those indented deeper than it, blank lines included.
function block(lines, start, depth = indent(lines[start])) {
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || indent(lines[end]) > depth)) end++;
  return lines.slice(start, end);
}

/**
 * Lines granting a write permission. Only release.yml's `release` job may: `contents` for the draft,
 * and `id-token` and `attestations` for the build attestation of its files.
 */
function writeGrantViolations(name, lines) {
  const allowed = new Set();
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const release = lines.findIndex((line, index) => index > jobs && /^ {2}release:\s*$/.test(line));
  if (name === "release.yml" && jobs >= 0 && release >= 0) {
    const job = block(lines, release);
    const permissions = job.findIndex((line) => /^ {4}permissions:\s*$/.test(line));
    if (permissions >= 0)
      block(job, permissions).forEach((line, offset) => {
        if (/^ {6}(?:contents|id-token|attestations):\s*write\s*$/.test(line))
          allowed.add(release + permissions + offset);
      });
  }
  return lines.filter((line, index) => /:\s*write\b|write-all/.test(line) && !allowed.has(index));
}

test("there are workflows to check", () => assert.ok(workflows.length > 0));

test("only release.yml's release job may write: contents, and what attesting its files needs", () => {
  const release = [
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build:",
    "    timeout-minutes: 5",
    "  release:",
    "    permissions:",
    "      contents: write",
    "      id-token: write",
    "      attestations: write",
    "    timeout-minutes: 5",
  ];
  assert.deepEqual(writeGrantViolations("release.yml", release), []);
  assert.equal(
    writeGrantViolations("release.yml", [
      "jobs:",
      "  build:",
      "    permissions:",
      "      id-token: write",
    ]).length,
    1,
  );
  assert.equal(writeGrantViolations("ci.yml", release).length, 3);
  assert.equal(
    writeGrantViolations("release.yml", ["permissions:", "  contents: write"]).length,
    1,
  );
  assert.equal(
    writeGrantViolations(
      "release.yml",
      release.map((l) => l.replace("contents: write", "packages: write")),
    ).length,
    1,
  );
  assert.equal(
    writeGrantViolations("release.yml", [
      "jobs:",
      "  build:",
      "    permissions:",
      "      contents: write",
    ]).length,
    1,
  );
  assert.equal(writeGrantViolations("release.yml", ["permissions: write-all"]).length, 1);
  assert.equal(
    writeGrantViolations("release.yml", ["jobs:", "  release:", "    permissions: write-all"])
      .length,
    1,
  );
});

test("a release attests the files its checksum list names, after checking them and before the draft", () => {
  const { lines } = workflows.find(({ name }) => name === "release.yml")!;
  const at = (pattern: RegExp) => lines.findIndex((line) => pattern.test(line));
  const checked = at(/sha256sum --check SHA256SUMS/);
  const attest = at(/uses:\s*actions\/attest@[0-9a-f]{40}/);
  const draft = at(/gh release create/);
  assert.ok(checked >= 0 && attest > checked && draft > attest, "check, attest, then draft");
  let start = attest;
  while (!/^\s*-\s/.test(lines[start])) start--;
  assert.ok(
    block(lines, start).some((line) =>
      /^\s*subject-checksums:\s*release\/SHA256SUMS\s*$/.test(line),
    ),
    "the subjects are the files in release/SHA256SUMS",
  );
});

test("the Linux job updates an older build to a newer one, after the release's own files are kept", () => {
  const { lines } = workflows.find(({ name }) => name === "release.yml")!;
  const linux = lines.findIndex((line) => /^ {2}linux:\s*$/.test(line));
  const job = block(lines, linux);
  const at = (pattern: RegExp) => job.findIndex((line) => pattern.test(line));
  const kept = at(/uses:\s*actions\/upload-artifact@/);
  const older = at(/pnpm dist:linux --mock-updates/);
  const raised = at(/node scripts\/set-version\.mjs/);
  const smoke = at(/xvfb-run -a node scripts\/update-smoke\.mjs \S+ release-mock\s*$/);
  // The version change must not reach the files a release publishes.
  assert.ok(
    kept >= 0 && older > kept && raised > older && smoke > raised,
    "keep, build, raise, update",
  );
  assert.ok(
    job.slice(raised, smoke).some((line) => /pnpm dist:linux --mock-updates/.test(line)),
    "the newer version is built before the update",
  );
  // The draft waits for this job, so a failed update stops the release.
  const release = lines.findIndex((line) => /^ {2}release:\s*$/.test(line));
  assert.ok(block(lines, release).some((line) => /^ {4}needs:.*\blinux\b/.test(line)));
});

test("the desktop smoke runs on Windows as well as Linux, and the package smokes read the window", () => {
  const { lines } = workflows.find(({ name }) => name === "ci.yml")!;
  const systems = lines.flatMap((line, index) => {
    if (!/pnpm desktop:smoke/.test(line)) return [];
    let start = index;
    while (!/^\s*-\s/.test(lines[start])) start--;
    const step = block(lines, start).join("\n");
    return [/if: runner\.os == '(\w+)'/.exec(step)?.[1]];
  });
  assert.deepEqual(systems.sort(), ["Linux", "Windows"]);
  for (const script of ["installer-smoke", "linux-smoke"])
    assert.match(
      readFileSync(new URL(`${script}.mjs`, import.meta.url), "utf8"),
      /await step\("window page"[\s\S]{0,200}windowShowsApp\(debugPort\)/,
      `${script} checks the packaged window's page`,
    );
});

test("a pull request that changes what a package holds builds and smokes the packages", () => {
  const { lines } = workflows.find(({ name }) => name === "release.yml")!;
  const paths = block(
    lines,
    lines.findIndex((line) => /^ {4}paths:\s*$/.test(line)),
  ).map((line) =>
    line
      .trim()
      .replace(/^- /, "")
      .replace(/^"(.*)"$/, "$1"),
  );
  // The app, the coordinator, the web pages and the shared schemas all ship in the installer.
  for (const path of [
    "apps/desktop/**",
    "apps/server/**",
    "apps/web/**",
    "packages/contracts/**",
    "scripts/**",
    "pnpm-lock.yaml",
  ])
    assert.ok(paths.includes(path), `${path} runs the package checks`);
  // Tests ship in no package.
  assert.ok(paths.includes("!**/*.test.ts") && paths.includes("!**/*.test.tsx"));
});

test("the Linux packages are built from a commit whose tests passed on Linux", () => {
  const { lines } = workflows.find(({ name }) => name === "release.yml")!;
  const job = block(
    lines,
    lines.findIndex((line) => /^ {2}linux:\s*$/.test(line)),
  );
  const tested = job.findIndex((line) => /run: pnpm build && pnpm run test:run\s*$/.test(line));
  const packaged = job.findIndex((line) => /pnpm dist:linux/.test(line));
  assert.ok(tested >= 0 && packaged > tested, "test, then package");
});

test("the checks run the end-to-end tests that need no model", () => {
  const { lines } = workflows.find(({ name }) => name === "ci.yml")!;
  const run = lines.findIndex((line) => /^\s*pnpm test:e2e:ci\s*$/.test(line));
  assert.ok(run >= 0, "ci.yml runs pnpm test:e2e:ci");
  let start = run;
  while (!/^\s*-\s/.test(lines[start])) start--;
  assert.match(block(lines, start).join("\n"), /if: runner\.os == 'Linux'/);
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    .scripts as Record<string, string>;
  // A test judged by a model carries the "agent" tag; CI has no model sign-in.
  assert.equal(scripts["test:e2e:ci"], "e2e run --exclude-tag agent");
  const tests = new URL("../tests/", import.meta.url);
  for (const file of readdirSync(tests)) {
    const text = readFileSync(new URL(file, tests), "utf8");
    for (const registration of text.split("\ntest(").slice(1)) {
      const [head, rest = ""] = registration.split("async ({", 2);
      if (/\bagent\b/.test(rest.split("}")[0]!))
        assert.match(head!, /tags: \["agent"\]/, `${file}: a test with agent steps is tagged`);
    }
  }
});

for (const { name, lines } of workflows) {
  test(`${name}: every action is pinned to a full commit`, () => {
    for (const line of lines) {
      const used = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line)?.[1];
      if (!used || used.startsWith("./")) continue;
      assert.match(used, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${used} is not pinned`);
      assert.match(line, /#\s*v\d/, `${name}: ${used} lacks its # vX.Y.Z comment`);
    }
  });

  test(`${name}: checkout keeps no GitHub token`, () => {
    lines.forEach((line, index) => {
      if (!/uses:\s*actions\/checkout@/.test(line)) return;
      // The step is the list item that holds this `uses:`, whether `- uses:` or a later key.
      let start = index;
      while (start > 0 && !/^\s*-\s/.test(lines[start])) start--;
      const step = block(lines, start);
      assert.ok(
        step.some((entry) => /^\s*persist-credentials:\s*false\s*$/.test(entry)),
        `${name}:${index + 1} checkout must set persist-credentials: false`,
      );
    });
  });

  test(`${name}: read-only token, no pull_request_target`, () => {
    assert.ok(
      lines.some((line) => /^permissions:/.test(line)),
      `${name}: needs top-level permissions`,
    );
    for (const line of lines) {
      assert.doesNotMatch(
        line,
        /pull_request_target/,
        `${name}: pull_request_target is not allowed`,
      );
    }
    assert.deepEqual(writeGrantViolations(name, lines), [], `${name}: write permission`);
  });

  test(`${name}: every job has a time limit`, () => {
    const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    assert.ok(jobs >= 0, `${name}: no jobs`);
    lines.forEach((line, index) => {
      if (index <= jobs || !/^ {2}[\w-]+:\s*$/.test(line)) return;
      assert.ok(
        block(lines, index).some((entry) => /^ {4}timeout-minutes:\s*\d+/.test(entry)),
        `${name}: job ${line.trim()} needs timeout-minutes`,
      );
    });
  });
}
