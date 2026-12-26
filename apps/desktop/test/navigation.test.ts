import assert from "node:assert/strict";
import test from "node:test";
import {
  externalApplicationUrl,
  externalIssueUrl,
  externalPackageUrl,
  externalRepositoryUrl,
} from "../dist/navigation.js";
import { openAddress, openAddressPath } from "@versionstead/contracts/desktop";
import { launchAddressPath } from "../dist/window.js";

test("package pages open only for valid package names on npmjs.com", () => {
  for (const url of [
    "https://www.npmjs.com/package/lodash",
    "https://www.npmjs.com/package/@types/node",
    "https://www.npmjs.com/package/JSONStream",
  ])
    assert.equal(externalPackageUrl(url), url);
  for (const url of [
    "http://www.npmjs.com/package/lodash",
    "https://npmjs.com/package/lodash",
    "https://www.npmjs.com.evil.example/package/lodash",
    "https://owner@www.npmjs.com/package/lodash",
    "https://www.npmjs.com:444/package/lodash",
    "https://www.npmjs.com/package/lodash?activeTab=versions",
    "https://www.npmjs.com/package/lodash#readme",
    "https://www.npmjs.com/package/lodash?",
    "https://www.npmjs.com/package/lodash/v/4.17.21",
    "https://www.npmjs.com/package/@scope",
    "https://www.npmjs.com/package/../settings",
    "https://www.npmjs.com/package/%2e%2e",
    "https://www.npmjs.com/package/a%2fb",
    "https://www.npmjs.com/package/",
    "https://www.npmjs.com/settings/profile",
    `https://www.npmjs.com/package/${"a".repeat(215)}`,
    "javascript:alert(1)",
    "file:///C:/Windows/notepad.exe",
    "invalid",
  ])
    assert.equal(externalPackageUrl(url), null, url);
});

test("repository pages open only for plain GitHub and GitLab repository URLs", () => {
  for (const url of [
    "https://github.com/Sandesh-Solabannavar/versionstead",
    "https://github.com/octo_org/repo.name",
    "https://gitlab.com/group/project",
    "https://gitlab.com/group/subgroup/deep/project",
    "https://github.com/a/b",
    "https://github.com/Owner-1/repo_name.v2",
    "https://gitlab.com/g1/s-2/p.3",
  ])
    assert.equal(externalRepositoryUrl(url), url);
  for (const url of [
    "http://github.com/owner/repo",
    "https://github.com.evil.example/owner/repo",
    "https://www.github.com/owner/repo",
    "https://token@github.com/owner/repo",
    "https://github.com:444/owner/repo",
    "https://github.com/owner/repo?tab=readme",
    "https://github.com/owner/repo#readme",
    "https://github.com/owner",
    "https://github.com/owner/repo/issues",
    "https://github.com/owner/../settings",
    "https://github.com/owner/%2e%2e",
    "https://github.com/owner/re%70o",
    "https://gitlab.com/project",
    "https://gitlab.com/group/../admin",
    // Every segment starts with a letter or digit, so GitLab's /-/ routes and dot or underscore
    // pages are not repositories.
    "https://gitlab.com/group/project/-/issues",
    "https://gitlab.com/group/project/-/merge_requests/1",
    "https://gitlab.com/-/profile",
    "https://gitlab.com/group/-/project",
    "https://gitlab.com/group/.hidden/project",
    "https://gitlab.com/group/_internal/project",
    "https://github.com/-/profile",
    "https://github.com/owner/-repo",
    "https://github.com/owner/.github",
    "https://github.com/_owner/repo",
    "https://bitbucket.org/owner/repo",
    "javascript:alert(1)",
    "invalid",
  ])
    assert.equal(externalRepositoryUrl(url), null, url);
});

test("the window-open allowlist combines advisories, packages, repositories and the release page", () => {
  for (const url of [
    "https://osv.dev/vulnerability/GHSA-abcd-1234-wxyz",
    "https://www.npmjs.com/package/@types/node",
    "https://github.com/owner/repo",
    "https://gitlab.com/group/subgroup/project",
    "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.2.0",
  ])
    assert.equal(externalApplicationUrl(url), url);
  for (const url of [
    "https://example.com/",
    "https://github.com/other/app/releases/tag/v0.2.0",
    "https://osv.dev/vulnerability/CVE-2026-1?next=elsewhere",
  ])
    assert.equal(externalApplicationUrl(url), null, url);
});

test("a new-issue page opens only with a title and a body, on a repository of GitHub or GitLab", () => {
  for (const url of [
    "https://github.com/owner/repo.js/issues/new?title=High%20severity%20advisory%3A%20lodash&body=-%20Package%3A%20%60lodash%60%0A",
    "https://gitlab.com/group/sub/project/-/issues/new?issue[title]=Update%20available&issue[description]=text",
  ]) {
    assert.equal(externalIssueUrl(url), url);
    assert.equal(externalApplicationUrl(url), url);
  }
  for (const url of [
    "http://github.com/owner/repo/issues/new?title=a&body=b",
    "https://github.com.evil.example/owner/repo/issues/new?title=a&body=b",
    "https://token@github.com/owner/repo/issues/new?title=a&body=b",
    "https://github.com:444/owner/repo/issues/new?title=a&body=b",
    "https://github.com/owner/repo/issues/new?title=a&body=b#x",
    // Anything beyond a title and a body would act for the owner: labels, people, a template.
    "https://github.com/owner/repo/issues/new?title=a&body=b&labels=bug",
    "https://github.com/owner/repo/issues/new?title=a&body=b&assignees=octocat",
    "https://github.com/owner/repo/issues/new?title=a&template=x.md",
    "https://github.com/owner/repo/issues/new?title=a&title=b&body=c",
    "https://github.com/owner/repo/issues/new",
    "https://github.com/owner/repo/issues/new?body=b&title=a",
    "https://github.com/owner/repo/issues/1?title=a&body=b",
    "https://github.com/owner/repo/pulls/new?title=a&body=b",
    "https://github.com/owner/issues/new?title=a&body=b",
    "https://github.com/owner/repo/extra/issues/new?title=a&body=b",
    "https://github.com/owner/../issues/new?title=a&body=b",
    "https://gitlab.com/group/project/-/issues/new?title=a&body=b",
    "https://gitlab.com/group/project/-/issues/new?issue[title]=a&issue[description]=b&issue[confidential]=true",
    "https://gitlab.com/group/project/-/merge_requests/new?issue[title]=a&issue[description]=b",
    "https://gitlab.com/project/-/issues/new?issue[title]=a&issue[description]=b",
    "https://gitlab.com/group/project/issues/new?issue[title]=a&issue[description]=b",
    `https://github.com/owner/repo/issues/new?title=a&body=${"b".repeat(8000)}`,
  ]) {
    assert.equal(externalIssueUrl(url), null, url);
    assert.equal(externalApplicationUrl(url), null, url);
  }
});

test("an outside address opens one of a short list of pages, and nothing else", () => {
  const pages: [Parameters<typeof openAddress>[0], string, string][] = [
    [{ page: "attention" }, "versionstead://open/", "/"],
    [{ page: "pc" }, "versionstead://open/pc", "/pc"],
    [{ page: "projects" }, "versionstead://open/projects", "/projects"],
    [
      { page: "project", id: "0b0f6f0e-8a4c-4a55-9d7e-2f1f3a1c9d10" },
      "versionstead://open/project/0b0f6f0e-8a4c-4a55-9d7e-2f1f3a1c9d10",
      "/projects?project=0b0f6f0e-8a4c-4a55-9d7e-2f1f3a1c9d10",
    ],
    [
      { page: "finding", id: "advisory:shop:GHSA-1/x y" },
      "versionstead://open/finding/advisory%3Ashop%3AGHSA-1%2Fx%20y",
      "/?finding=advisory%3Ashop%3AGHSA-1%2Fx%20y",
    ],
    [
      { page: "find", q: "left-pad & co" },
      "versionstead://open/find?q=left-pad%20%26%20co",
      "/find?q=left-pad%20%26%20co",
    ],
  ];
  for (const [target, address, path] of pages) {
    assert.equal(openAddress(target), address);
    assert.equal(openAddressPath(address), path, address);
  }
  assert.equal(openAddressPath("versionstead://open"), "/");
  assert.equal(openAddressPath("versionstead://open/find"), "/find");
  // The address parser resolves dot segments first, so this is the first page, not a way out.
  assert.equal(openAddressPath("versionstead://open/project/.."), "/");
  for (const address of [
    // The app's own pages are served from this host; an outside address never names one.
    "versionstead://app/",
    "versionstead://app/settings/connections",
    "versionstead://open/settings/connections",
    "versionstead://open/service",
    "versionstead://open/finding",
    "versionstead://open/finding/a/b",
    `versionstead://open/finding/${"x".repeat(201)}`,
    "versionstead://open/finding/a%0Ab",
    "versionstead://open/finding/%E0%A4%A",
    "versionstead://open/project/has%20space",
    "versionstead://open/pc?item=x",
    "versionstead://open/pc/extra",
    "versionstead://open/find?q=a&filter=new",
    "versionstead://open/find?q=a&q=b",
    `versionstead://open/find?q=${"x".repeat(201)}`,
    "versionstead://open/pc#x",
    "versionstead://owner@open/pc",
    "versionstead://open:1/pc",
    "versionstead://OPEN.example/pc",
    "https://open/pc",
    "versionstead:open/pc",
    "--quit",
    "",
  ])
    assert.equal(openAddressPath(address), null, address);

  // Launch arguments come in no fixed order and with Chromium's own beside them.
  assert.equal(
    launchAddressPath([
      "/opt/Versionstead/versionstead",
      "--original-process-start-time=1",
      "versionstead://open/pc",
    ]),
    "/pc",
  );
  assert.equal(
    launchAddressPath(["versionstead://open/settings", "versionstead://open/projects"]),
    "/projects",
  );
  assert.equal(launchAddressPath(["/opt/Versionstead/versionstead", "--hidden"]), null);
});
