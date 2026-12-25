import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Dependency, Project } from "@versionstead/contracts/monitoring";
import { declaredRuntimes, nodeConflict, pcRuntimes } from "../dist/adapters/runtimes.js";
import { inspectProject, selectDirectory } from "../dist/adapters/projects.js";
import { inspectRepository } from "../dist/adapters/repositories.js";

const none = { nvmrc: null, nodeVersion: null };
const locked = (
  packageName: string,
  resolved: string,
  origin: Dependency["origin"] = "registry",
): Dependency => ({
  id: `${packageName}@${resolved}`,
  name: packageName,
  packageName,
  requested: null,
  resolved,
  origin,
  role: "transitive",
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  advisoryStatus: "not-checked",
  advisoryIds: [],
});
const lockfile = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { dependencies: { example: "^1.0.0" } },
    "node_modules/example": {
      version: "1.0.0",
      resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
    },
  },
});
const repositoryProject: Project = {
  id: "project",
  name: "fixture/repo",
  path: "https://github.com/fixture/repo",
  mode: "maintained",
  packageManager: "unknown",
  manifestPath: null,
  lockfilePath: null,
  evidence: {
    status: "not-scanned",
    lastAttempt: null,
    lastSuccess: null,
    coverage: [],
    errors: [],
  },
  dependencies: [],
  createdAt: "2026-10-08T00:00:00.000Z",
  repository: {
    provider: "github",
    repositoryId: "1",
    name: "fixture/repo",
    ref: "main",
    commit: null,
    url: "https://github.com/fixture/repo",
  },
};

test("declared runtimes use the lowest engines major, numeric version files, pnpm, and the locked electron", () => {
  const { runtimes, notes } = declaredRuntimes(
    {
      engines: { node: "^20.9.0 || >=22" },
      packageManager:
        "pnpm@9.15.0+sha512.76e2379760a4328ec4415815bcd6628dee727af3779aaa4c914e3944156c4299921a89f976381ee107d41f12cfa4b66681ca9c718f0668fa0831ed4c6d8ba56c",
    },
    { nvmrc: "v20.11.1\n# team default\n", nodeVersion: "22" },
    [
      locked("electron", "38.2.1"),
      locked("electron", "38.2.1"),
      locked("electron", "39.0.0", "unknown"),
    ],
  );
  assert.deepEqual(runtimes, [
    // The version file's own version is the one in use; the engines floor agrees with it.
    { product: "nodejs", cycle: "20", version: "20.11.1", sources: [".nvmrc", "engines.node"] },
    { product: "nodejs", cycle: "22", version: "22", sources: [".node-version"] },
    { product: "pnpm", cycle: "9", version: "9.15.0", sources: ["packageManager"] },
    { product: "electron", cycle: "38", version: "38.2.1", sources: ["electron in the lockfile"] },
  ]);
  assert.deepEqual(notes, []);
  assert.equal(
    declaredRuntimes({ engines: { node: ">=18 <20 || >=22" } }, none, []).runtimes[0].cycle,
    "18",
  );
});

test("a project's own frameworks are checked by their locked version, a transitive copy is not", () => {
  const direct = (name: string, resolved: string): Dependency => ({
    ...locked(name, resolved),
    role: "production",
  });
  const { runtimes, notes } = declaredRuntimes({}, none, [
    direct("next", "14.2.3"),
    direct("nuxt", "3.11.0"),
    direct("@angular/core", "19.2.0"),
    { ...direct("react", "18.3.1"), role: "development" },
    direct("vue", "3.4.38"),
    // Another package's React says nothing about the project's own.
    locked("react", "17.0.2"),
    { ...direct("vue", "2.7.16"), origin: "unknown" },
    direct("preact", "10.0.0"),
  ]);
  assert.deepEqual(runtimes, [
    { product: "nextjs", cycle: "14", version: "14.2.3", sources: ["next in the lockfile"] },
    { product: "nuxt", cycle: "3", version: "3.11.0", sources: ["nuxt in the lockfile"] },
    {
      product: "angular",
      cycle: "19",
      version: "19.2.0",
      sources: ["@angular/core in the lockfile"],
    },
    { product: "react", cycle: "18", version: "18.3.1", sources: ["react in the lockfile"] },
    // endoflife.date lists Vue by minor line.
    { product: "vue", cycle: "3.4", version: "3.4.38", sources: ["vue in the lockfile"] },
  ]);
  assert.deepEqual(notes, []);
});

test("volta.node, .tool-versions and engines.bun name runtimes too", () => {
  const result = declaredRuntimes(
    { volta: { node: "20.11.1" }, engines: { bun: ">=1.1", node: ">=22" } },
    {
      ...none,
      toolVersions:
        "# tools\nnodejs 22.3.0 20.1.0\nbun 1.2.3 # pinned\npnpm 9.15.0\npython 3.12.1\nnode lts\n",
    },
    [],
  );
  assert.deepEqual(result.runtimes, [
    { product: "nodejs", cycle: "20", version: "20.11.1", sources: ["volta.node"] },
    // The first version on a line is the one in use; the rest are fallbacks.
    {
      product: "nodejs",
      cycle: "22",
      version: "22.3.0",
      sources: [".tool-versions", "engines.node"],
    },
    { product: "bun", cycle: "1", version: "1.2.3", sources: [".tool-versions", "engines.bun"] },
    { product: "pnpm", cycle: "9", version: "9.15.0", sources: [".tool-versions"] },
  ]);
  assert.deepEqual(result.notes, [
    '.tool-versions names "lts"; only numeric Node.js versions are checked for end of life.',
    "engines.node (>=22) does not include Node.js 20.11.1 (volta.node).",
  ]);
  assert.equal("nodeRange" in result, false, "volta.node names the Node.js in use");
  assert.equal(
    "nodeRange" in
      declaredRuntimes({ engines: { node: ">=22" } }, { ...none, toolVersions: "node 22" }, []),
    false,
  );
  // A tool file that names no Node.js leaves This PC's to be held to the range.
  assert.equal(
    declaredRuntimes({ engines: { node: ">=22" } }, { ...none, toolVersions: "bun 1.2.3" }, [])
      .nodeRange,
    ">=22",
  );
  assert.deepEqual(declaredRuntimes({ engines: { bun: "^1.1.0" } }, none, []), {
    runtimes: [{ product: "bun", cycle: "1", version: "^1.1.0", sources: ["engines.bun"] }],
    notes: [],
  });
  assert.deepEqual(declaredRuntimes({ engines: { bun: "canary" } }, none, []), {
    runtimes: [],
    notes: ["engines.bun is not a valid SemVer range; its Bun end of life was not checked."],
  });
  const unsafe = declaredRuntimes(
    { volta: { node: "$(id)" } },
    { ...none, toolVersions: "bun $(id)\npnpm latest\n" },
    [],
  );
  assert.deepEqual(unsafe.runtimes, []);
  assert.deepEqual(unsafe.notes, [
    "volta.node has an unsupported value; its Node.js end of life was not checked.",
    ".tool-versions has an unsupported value; its Bun end of life was not checked.",
    '.tool-versions names "latest"; only numeric pnpm versions are checked for end of life.',
  ]);
});

test("a version file names the Node.js in use, so an engines.node floor below it is a note, not a runtime", () => {
  const floor = { engines: { node: ">=16" } };
  assert.deepEqual(declaredRuntimes(floor, { nvmrc: "22.3.0", nodeVersion: null }, []), {
    runtimes: [{ product: "nodejs", cycle: "22", version: "22.3.0", sources: [".nvmrc"] }],
    notes: [
      "engines.node allows Node.js 16 and later; .nvmrc names the version in use, so only that is checked for end of life.",
    ],
  });
  assert.deepEqual(declaredRuntimes(floor, { nvmrc: "20", nodeVersion: "22" }, []).notes, [
    "engines.node allows Node.js 16 and later; .nvmrc and .node-version name the version in use, so only that is checked for end of life.",
  ]);
  // Nothing else names a version: the floor is all that is declared, and it is still checked.
  assert.deepEqual(declaredRuntimes(floor, none, []), {
    runtimes: [{ product: "nodejs", cycle: "16", version: ">=16", sources: ["engines.node"] }],
    notes: [],
    // No file names the Node.js in use, so the range is left for This PC's Node.js to be held to.
    nodeRange: ">=16",
  });
  // A version file that names no number does not say what is in use.
  const alias = declaredRuntimes(floor, { nvmrc: "lts/*", nodeVersion: null }, []);
  assert.deepEqual(
    alias.runtimes.map((runtime) => [runtime.cycle, runtime.sources]),
    [["16", ["engines.node"]]],
  );
});

test("a version file outside engines.node is a note, and the range is handed on only when no file names a version", () => {
  const strict = { engines: { node: " >=22 " } };
  const outside = declaredRuntimes(strict, { nvmrc: "20.11.1", nodeVersion: null }, []);
  assert.ok(
    outside.notes.includes("engines.node (>=22) does not include Node.js 20.11.1 (.nvmrc)."),
    outside.notes.join(" | "),
  );
  assert.equal("nodeRange" in outside, false, "The file names the version in use, not This PC");
  const inside = declaredRuntimes(strict, { nvmrc: "22", nodeVersion: null }, []);
  assert.deepEqual(inside.notes, [], "Some Node.js 22 is allowed");
  assert.equal("nodeRange" in inside, false);
  // An alias names no number, yet it still says a version manager picks the Node.js.
  assert.equal(
    "nodeRange" in declaredRuntimes(strict, { nvmrc: "lts/*", nodeVersion: null }, []),
    false,
  );
  assert.equal(declaredRuntimes(strict, none, []).nodeRange, ">=22");
  assert.equal("nodeRange" in declaredRuntimes({ engines: { node: "soon" } }, none, []), false);
});

test("a Node.js range is held to each declared Node.js: a floor by its lowest version, a version by overlap", () => {
  const node = (version: string, ...sources: string[]) => ({
    product: "nodejs" as const,
    cycle: "0",
    version,
    sources,
  });
  assert.equal(nodeConflict(">=22", [node("20.11.1", ".nvmrc")]), "20.11.1 (.nvmrc)");
  assert.equal(
    nodeConflict(">=22", [node("20.11.1", ".nvmrc", "engines.node")]),
    "20.11.1 (.nvmrc)",
  );
  assert.equal(nodeConflict(">=22", [node("20", ".node-version")]), "20 (.node-version)");
  assert.equal(
    nodeConflict("^20.19.0 || >=22.12.0", [node("22", ".nvmrc")]),
    null,
    "Some Node.js 22 is in the range, and a bare major does not say which one runs",
  );
  assert.equal(
    nodeConflict(">=20", [node(">=18", "engines.node")]),
    "18.0.0, the lowest version engines.node allows",
  );
  assert.equal(nodeConflict(">=18", [node(">=20", "engines.node")]), null);
  assert.equal(
    nodeConflict(">=22", [
      node("24.1.0", ".nvmrc"),
      node("20.11.1", "Node.js on the owner's PATH"),
    ]),
    "20.11.1 (Node.js on the owner's PATH)",
    "The first Node.js left out is named",
  );
  assert.equal(
    nodeConflict(">=22", [
      { product: "pnpm", cycle: "9", version: "9.15.0", sources: ["packageManager"] },
    ]),
    null,
    "Only Node.js is held to a Node.js range",
  );
  assert.equal(nodeConflict(">=22", []), null);
  assert.equal(nodeConflict("whenever", [node("20.11.1", ".nvmrc")]), null);
});

test("unusual runtime declarations become notes, never guesses", () => {
  const cases: [Record<string, unknown>, Record<string, string>, RegExp][] = [
    [{ engines: { node: "*" } }, {}, /does not set a minimum Node\.js major version/],
    [{ engines: { node: ">=0.10" } }, {}, /does not set a minimum Node\.js major version/],
    [{ engines: { node: "latest and greatest" } }, {}, /not a valid SemVer range/],
    [{ engines: { node: `>=${"9".repeat(200)}` } }, {}, /not a valid SemVer range/],
    [{ engines: { node: "lts/*" } }, {}, /not a valid SemVer range/],
    [{ engines: { node: ">=20 <19" } }, {}, /not a valid SemVer range/],
    [{}, { nvmrc: "lts/*" }, /\.nvmrc names "lts\/\*"; only numeric Node\.js versions are checked/],
    [{}, { nvmrc: "lts/iron" }, /\.nvmrc names "lts\/iron"/],
    [{}, { nodeVersion: "node" }, /\.node-version names "node"/],
    [{}, { nvmrc: "$(curl https://example.invalid)" }, /\.nvmrc has an unsupported value/],
    [{}, { nvmrc: "20\u202e" }, /\.nvmrc has an unsupported value/],
    [{}, { nodeVersion: "a".repeat(41) }, /\.node-version has an unsupported value/],
    [
      { packageManager: "yarn@4.5.0" },
      {},
      /packageManager names yarn; only pnpm's end of life is checked/,
    ],
  ];
  for (const [manifest, files, note] of cases) {
    const result = declaredRuntimes(manifest, { ...none, ...files }, []);
    assert.deepEqual(result.runtimes, [], JSON.stringify([manifest, files]));
    assert.match(result.notes.join("\n"), note);
    assert.ok(!result.notes.join("\n").includes("curl"), "Unsafe file content is never echoed");
    assert.ok(!result.notes.join("\n").includes("\u202e"), "Control characters are never echoed");
    assert.ok(!result.notes.join("\n").includes("a".repeat(41)), "Long values are never echoed");
  }
  assert.deepEqual(
    declaredRuntimes({ engines: { node: 20 } }, { nvmrc: "\n\n", nodeVersion: "" }, []),
    {
      runtimes: [],
      notes: [],
    },
  );
  // A manifest of any shape is read, not trusted: nothing throws and nothing is declared.
  for (const manifest of [
    { engines: null },
    { engines: [] },
    { engines: "node" },
    { engines: { node: null } },
    { engines: { node: "  " } },
    { packageManager: 42 },
  ])
    assert.deepEqual(
      declaredRuntimes(manifest, none, []),
      { runtimes: [], notes: [] },
      JSON.stringify(manifest),
    );
});

test("This PC's runtimes are the captured PATH Node.js and Bun; a missing capture is a note", () => {
  const npm: import("@versionstead/contracts/monitoring").GlobalToolSource = {
    manager: "npm",
    status: "detected",
    version: "11.7.0",
    root: "C:\\npm\\node_modules",
    registry: "public",
    blockedScopes: [],
    checkedAt: "2026-10-08T00:00:00.000Z",
    error: null,
    nodeVersion: "24.13.1",
  };
  const bun: import("@versionstead/contracts/monitoring").GlobalToolSource = {
    manager: "bun",
    status: "detected",
    version: "1.4.0",
    root: "C:\\bun\\node_modules",
    registry: "public",
    blockedScopes: [],
    checkedAt: "2026-10-08T00:00:00.000Z",
    error: null,
  };
  const node = {
    product: "nodejs",
    cycle: "24",
    version: "24.13.1",
    sources: ["Node.js on the owner's PATH"],
  };
  assert.deepEqual(pcRuntimes([npm, bun]), {
    runtimes: [node, { product: "bun", cycle: "1", version: "1.4.0", sources: ["Bun on this PC"] }],
    notes: [],
    complete: true,
  });
  const uncaptured = {
    runtimes: [],
    notes: [
      "The Node.js version on the owner's PATH was not captured; its end of life was not checked.",
    ],
    complete: false,
  };
  assert.deepEqual(
    pcRuntimes([
      { ...npm, nodeVersion: null },
      { ...bun, status: "not-installed", version: null, root: null },
    ]),
    uncaptured,
  );
  // Nothing captured at all, or a Node.js version that is not SemVer, is the same unknown.
  assert.deepEqual(pcRuntimes([]), uncaptured);
  assert.deepEqual(pcRuntimes([{ ...npm, nodeVersion: "latest" }]), uncaptured);
  // A Bun that is installed but whose version was not read is unknown, not absent: a note, and the
  // check is incomplete. One that is not installed adds nothing.
  for (const unread of [
    { ...bun, status: "unavailable", version: null, root: null },
    { ...bun, version: "not-a-version" },
    { ...bun, version: "" },
  ] as import("@versionstead/contracts/monitoring").GlobalToolSource[])
    assert.deepEqual(pcRuntimes([npm, unread]), {
      runtimes: [node],
      notes: ["Bun's version could not be read; its end of life was not checked."],
      complete: false,
    });
  assert.deepEqual(
    pcRuntimes([npm, { ...bun, status: "not-installed", version: null, root: null }]),
    { runtimes: [node], notes: [], complete: true },
  );
  assert.deepEqual(pcRuntimes([npm]), { runtimes: [node], notes: [], complete: true });
});

test("project inputs carry runtimes without failing on an unreadable runtime file", async (t) => {
  const root = await selectDirectory(await mkdtemp(join(tmpdir(), "versionstead-runtimes-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ engines: { node: ">=20" }, dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(join(root, "package-lock.json"), lockfile);
  await writeFile(join(root, ".nvmrc"), "2".repeat(5000));
  const inputs = await inspectProject(root);
  assert.deepEqual(inputs.runtimes, [
    { product: "nodejs", cycle: "20", version: ">=20", sources: ["engines.node"] },
  ]);
  assert.ok(inputs.coverage.some((line) => /\.nvmrc could not be read safely/.test(line)));
  assert.deepEqual(inputs.errors, []);
  const before = inputs.inputFingerprint;
  await writeFile(join(root, ".nvmrc"), "22\n");
  const changed = await inspectProject(root);
  assert.notEqual(changed.inputFingerprint, before, "Runtime files are collected inputs");
  assert.deepEqual(
    changed.runtimes.map((runtime) => [runtime.cycle, runtime.sources]),
    [["22", [".nvmrc"]]],
    "The readable file names the version in use, and the engines floor becomes a note",
  );
  assert.ok(
    changed.coverage.some((line) => /^engines\.node allows Node\.js 20 and later/.test(line)),
  );
  await writeFile(join(root, ".tool-versions"), "bun 1.2.3\n");
  const tools = await inspectProject(root);
  assert.notEqual(tools.inputFingerprint, changed.inputFingerprint);
  assert.deepEqual(
    tools.runtimes.map((runtime) => [runtime.product, runtime.version, runtime.sources]),
    [
      ["nodejs", "22", [".nvmrc"]],
      ["bun", "1.2.3", [".tool-versions"]],
    ],
  );
});

test("selected GitHub repositories read .nvmrc and .node-version at the resolved commit", async () => {
  const sha = "a".repeat(40);
  const files = {
    "package.json": JSON.stringify({ dependencies: { example: "^1.0.0" } }),
    "package-lock.json": lockfile,
    ".nvmrc": "v18.20.4\n",
    ".tool-versions": "pnpm 9.15.0\n",
  };
  const requested = [];
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/commits/main")) return Response.json({ sha });
    assert.equal(url.searchParams.get("ref"), sha);
    const name = decodeURIComponent(url.pathname.split("/contents/")[1] ?? "");
    requested.push(name);
    return files[name] === undefined
      ? new Response("", { status: 404 })
      : new Response(files[name]);
  };
  const inputs = await inspectRepository(repositoryProject, "fixture-token", fetcher);
  assert.ok(requested.includes(".nvmrc") && requested.includes(".node-version"));
  assert.deepEqual(inputs.runtimes, [
    { product: "nodejs", cycle: "18", version: "18.20.4", sources: [".nvmrc"] },
    { product: "pnpm", cycle: "9", version: "9.15.0", sources: [".tool-versions"] },
  ]);
});

test("a runtime file a project cannot supply safely is a coverage note, never a failed scan or a command", async (t) => {
  const root = await selectDirectory(await mkdtemp(join(tmpdir(), "versionstead-runtimes-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ engines: { node: "lts/*" }, dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(join(root, "package-lock.json"), lockfile);
  await mkdir(join(root, ".nvmrc"));
  await writeFile(join(root, ".node-version"), "$(touch executed)\n");
  const inputs = await inspectProject(root);
  assert.deepEqual(inputs.runtimes, []);
  const notes = inputs.coverage.join("\n");
  assert.match(notes, /engines\.node is not a valid SemVer range/);
  assert.match(notes, /\.nvmrc could not be read safely/);
  assert.match(notes, /\.node-version has an unsupported value/);
  assert.ok(!notes.includes("touch"), "File content is never echoed");
  assert.deepEqual(inputs.errors, []);
  await assert.rejects(readFile(join(root, "executed")), { code: "ENOENT" });
});

test("a provider failure on a runtime file is a coverage note, never a failed scan", async () => {
  const files = {
    "package.json": JSON.stringify({ dependencies: { example: "^1.0.0" } }),
    "package-lock.json": lockfile,
    ".node-version": "20.1.0\n",
  };
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/commits/main")) return Response.json({ sha: "a".repeat(40) });
    const name = decodeURIComponent(url.pathname.split("/contents/")[1] ?? "");
    if (name === ".nvmrc") return new Response("busy", { status: 503 });
    return files[name] === undefined
      ? new Response("", { status: 404 })
      : new Response(files[name]);
  };
  const inputs = await inspectRepository(repositoryProject, "fixture-token", fetcher);
  assert.deepEqual(inputs.runtimes, [
    { product: "nodejs", cycle: "20", version: "20.1.0", sources: [".node-version"] },
  ]);
  assert.ok(inputs.coverage.some((line) => /\.nvmrc could not be read safely/.test(line)));
  assert.deepEqual(inputs.errors, []);
});
