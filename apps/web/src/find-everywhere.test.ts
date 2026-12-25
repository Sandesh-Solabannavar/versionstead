import assert from "node:assert/strict";
import test from "node:test";
import type {
  Dependency,
  Finding,
  Installation,
  Project,
} from "@versionstead/contracts/monitoring";
import { findEverywhere, type FindSource } from "./find-everywhere.ts";

const checked = "2026-12-20T12:00:00Z";
const evidence = {
  status: "complete" as const,
  lastAttempt: checked,
  lastSuccess: checked,
  coverage: [],
  errors: [],
};
const dep = (
  name: string,
  resolved: string | null,
  changes: Partial<Dependency> = {},
): Dependency => ({
  id: `${changes.importer ?? "."}:${name}:${resolved}`,
  name,
  packageName: name,
  requested: "^1.0.0",
  resolved,
  origin: "registry",
  role: "production",
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  versionStatus: "checked",
  advisoryStatus: "checked",
  advisoryIds: [],
  ...changes,
});
const project = (
  name: string,
  dependencies: Dependency[],
  changes: Partial<Project> = {},
): Project => ({
  id: name,
  name,
  path: `/code/${name}`,
  mode: "maintained",
  packageManager: "npm",
  manifestPath: null,
  lockfilePath: null,
  evidence,
  dependencies,
  createdAt: "2026-10-01T00:00:00Z",
  ...changes,
});
const tool = (name: string, version: string): Installation => ({
  id: `${name}-npm`,
  name,
  version,
  source: "npm global",
  scope: "user",
  channel: "stable",
  packageId: name,
  manager: "npm",
  origin: "registry",
  availableVersion: null,
  updateStatus: "current",
});
const advisory = (
  subjectId: string,
  name: string,
  installedVersion: string,
  changes: Partial<Finding> = {},
): Finding => ({
  id: `${subjectId}:${name}:${installedVersion}`,
  kind: "advisory",
  subjectId,
  subjectLabel: subjectId,
  name,
  packageName: name,
  installedVersion,
  availableVersion: "4.17.21",
  severity: "high",
  source: "OSV",
  description: `${name}: Prototype pollution`,
  advisoryUrl: "https://osv.dev/vulnerability/GHSA-jf85-cpcp-j695",
  detectedAt: checked,
  lastSeenAt: checked,
  aliases: ["CVE-2019-10744"],
  ...changes,
});
const source = (
  computerId: string | null,
  label: string,
  projects: Project[],
  installations: Installation[] = [],
  findings: Finding[] = [],
): FindSource => ({
  computerId,
  label,
  snapshot: {
    device: { id: computerId ?? "pc", label, platform: "linux" },
    inventory: { evidence, installations },
    projects,
    findings,
  },
});
const id = "GHSA-jf85-cpcp-j695";

const everything = [
  source(
    null,
    "This PC",
    [
      project("shop", [
        dep("lodash", "4.17.11", { advisoryIds: [id] }),
        dep("lodash", "4.17.21", { importer: "packages/web", role: "development" }),
      ]),
      project("admin", [dep("lodash", "4.17.21", { role: "transitive" }), dep("react", "19.1.0")]),
    ],
    [tool("lodash", "4.17.11"), tool("tsx", "4.20.0")],
    [advisory("shop", "lodash", "4.17.11"), advisory("pc", "lodash", "4.17.11")],
  ),
  source(
    "laptop",
    "Laptop",
    [project("blog", [dep("lodash", "4.17.11", { role: "transitive", advisoryIds: [id] })])],
    [],
    [advisory("blog", "lodash", "4.17.11")],
  ),
];

test("a package name lists every project and PC that uses it, with each place's versions, advisories and freshness", () => {
  const result = findEverywhere("lodash", everything);
  assert.equal(result.matches.length, 1);
  const [match] = result.matches;
  assert.equal(match!.kind, "package");
  assert.equal(match!.name, "lodash");
  assert.deepEqual(
    match!.places.map((place) => ({
      computer: place.computer,
      target: place.target,
      role: place.role,
      where: place.where,
      versions: place.versions,
      advisories: place.advisories,
      status: place.status,
      checkedAt: place.checkedAt,
    })),
    [
      {
        computer: "This PC",
        target: "admin",
        role: "indirect",
        where: [],
        versions: ["4.17.21"],
        advisories: [],
        status: "complete",
        checkedAt: checked,
      },
      {
        computer: "This PC",
        target: "shop",
        role: "direct",
        where: ["root", "packages/web"],
        versions: ["4.17.21", "4.17.11"],
        advisories: [id],
        status: "complete",
        checkedAt: checked,
      },
      {
        computer: "This PC",
        target: "Global tools",
        role: "global",
        where: ["npm global"],
        versions: ["4.17.11"],
        advisories: [id],
        status: "complete",
        checkedAt: checked,
      },
      {
        computer: "Laptop",
        target: "blog",
        role: "indirect",
        where: [],
        versions: ["4.17.11"],
        advisories: [id],
        status: "complete",
        checkedAt: checked,
      },
    ],
  );
  // What opens each place: a dependency or tool on this PC, the paired PC's page otherwise.
  assert.deepEqual(
    match!.places.map((place) => [place.computerId, place.projectId, place.openId]),
    [
      [null, "admin", ".:lodash:4.17.21"],
      [null, "shop", ".:lodash:4.17.11"],
      [null, null, "lodash-npm"],
      ["laptop", "blog", ".:lodash:4.17.11"],
    ],
  );
  assert.equal(result.targets, 5);
});

test("an advisory ID or its CVE number lists every place it affects, with the installed and fixed versions", () => {
  for (const query of ["ghsa-jf85", "CVE-2019-10744"]) {
    const result = findEverywhere(query, everything);
    assert.equal(result.matches.length, 1, query);
    const [match] = result.matches;
    assert.equal(match!.kind, "advisory");
    assert.equal(match!.name, id);
    assert.equal(match!.detail, "CVE-2019-10744 · Prototype pollution");
    assert.deepEqual(
      match!.places.map((place) => [
        place.computer,
        place.target,
        place.packageName,
        place.role,
        place.versions,
        place.fixedIn,
      ]),
      [
        ["This PC", "shop", "lodash", "direct", ["4.17.11"], "4.17.21"],
        ["This PC", "Global tools", "lodash", "global", ["4.17.11"], "4.17.21"],
        ["Laptop", "blog", "lodash", "indirect", ["4.17.11"], "4.17.21"],
      ],
    );
  }
});

test("what could not be searched is named, so nothing found is never read as not in use", () => {
  const failed = { ...evidence, status: "failed" as const };
  const never = { ...evidence, status: "not-scanned" as const, lastSuccess: null };
  const result = findEverywhere("left-pad", [
    source(null, "This PC", [
      project("shop", [dep("react", "19.1.0")]),
      project("old", [], { evidence: failed }),
      project("new", [], { evidence: never }),
    ]),
    { computerId: "laptop", label: "Laptop", snapshot: null },
  ]);
  assert.deepEqual(result.matches, []);
  assert.equal(result.targets, 4);
  assert.deepEqual(result.unread, ["Laptop"]);
  assert.deepEqual(result.unchecked, ["new"]);
  assert.deepEqual(result.earlier, ["old"]);
  // Nothing is searched for an empty question or a single letter.
  assert.deepEqual(findEverywhere(" ", everything).matches, []);
  assert.deepEqual(findEverywhere("l", everything).matches, []);
});

test("the exact name comes first, then names that start with the text, and the rest are counted", () => {
  const sources = [
    source(null, "This PC", [
      project("shop", [
        dep("preact", "10.0.0"),
        dep("react-dom", "19.1.0"),
        dep("react", "19.1.0"),
        dep("@types/react", "19.1.0"),
      ]),
    ]),
  ];
  assert.deepEqual(
    findEverywhere("React", sources).matches.map((match) => match.name),
    ["react", "react-dom", "@types/react", "preact"],
  );
  const few = findEverywhere("react", sources, 2);
  assert.deepEqual(
    few.matches.map((match) => match.name),
    ["react", "react-dom"],
  );
  assert.equal(few.more, 2);
});

test("a paired PC's targets are named with their PC where a list mixes PCs", () => {
  const never = { ...evidence, status: "not-scanned" as const, lastSuccess: null };
  const result = findEverywhere("react", [
    source(null, "This PC", []),
    source("laptop", "Laptop", [project("blog", [], { evidence: never })]),
  ]);
  assert.deepEqual(result.unchecked, ["blog (Laptop)"]);
});
