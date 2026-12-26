import assert from "node:assert/strict";
import test from "node:test";
import {
  credentialStorageLocation,
  credentialStorageMessage,
  providerPresentation,
} from "./source-control-status.ts";
import { redactedPlaceholder } from "./redacted-text.ts";
import { folderPlaceholder, repositoryLocation, repositoryMatches } from "./project-sources.ts";

test("provider rows distinguish tool discovery, connected accounts, paused scans, and retained errors", () => {
  const provider = {
    kind: "github" as const,
    enabled: false,
    account: null,
    checkedAt: null,
    error: null,
  };
  const tool = { available: true, version: "gh version 2.92.0" };
  assert.equal(providerPresentation(provider, tool).badge, "Not connected");
  assert.match(providerPresentation(provider, tool).description, /signed-in gh CLI/);
  assert.match(
    providerPresentation(provider, { ...tool, signedIn: null }).description,
    /your signed-in gh CLI/,
  );
  // A gh sign-in reads as signed in, with its account, before Versionstead holds a token for it.
  const signedIn = { ...tool, signedIn: true, account: "example" };
  assert.deepEqual(providerPresentation(provider, signedIn), {
    status: "available",
    badge: null,
    account: "example",
    description: " with the gh CLI · Turn on to scan repositories",
  });
  assert.match(
    providerPresentation(provider, { ...tool, signedIn: true }).description,
    /^Signed in with the gh CLI/,
  );
  assert.equal(providerPresentation({ ...provider, error: "Failed" }, signedIn).account, null);
  assert.match(
    providerPresentation(provider, { ...tool, signedIn: false }).description,
    /not signed in .* gh auth login/,
  );
  assert.match(
    providerPresentation(provider, { available: false, version: null }).description,
    /read-only token/,
  );
  assert.match(providerPresentation({ ...provider, kind: "gitlab" }, tool).description, /glab/);
  const connected = { ...provider, account: "example", enabled: true };
  assert.equal(
    providerPresentation(connected, { available: false, version: null }).status,
    "available",
  );
  assert.equal(providerPresentation(connected, signedIn).description, "");
  assert.equal(providerPresentation({ ...connected, enabled: false }, tool).badge, "Paused");
  const failed = providerPresentation({ ...connected, error: "Token expired" }, tool);
  assert.equal(failed.status, "attention");
  assert.equal(failed.description, "Token expired");
  assert.equal(failed.badge, "Needs attention");
});

// The concealed DOM must contain a scrambled placeholder, never the account text.
test("account placeholders and pasted repository URLs preserve privacy and source identity", () => {
  const account = "fixture-owner.name@example.com";
  const hidden = redactedPlaceholder(account);
  assert.notEqual(hidden, account);
  assert.equal(hidden.length, account.length);
  assert.equal(hidden, redactedPlaceholder(account));
  for (let i = 0; i < account.length; i++)
    if ("@.-_".includes(account[i]!)) assert.equal(hidden[i], account[i]);
  assert.deepEqual(repositoryLocation("https://github.com/owner/repo.git"), {
    kind: "github",
    name: "owner/repo",
  });
  assert.deepEqual(repositoryLocation("git@gitlab.com:group/subgroup/repo.git"), {
    kind: "gitlab",
    name: "group/subgroup/repo",
  });
  assert.deepEqual(repositoryLocation("https://gitlab.com/group/subgroup/repo/"), {
    kind: "gitlab",
    name: "group/subgroup/repo",
  });
  for (const url of [
    "https://user:secret@github.com/owner/repo",
    "http://github.com/owner/repo",
    "https://github.com.evil.example/owner/repo",
    "https://github.com/owner/repo/issues",
    "https://gitlab.com/group/repo?token=secret",
    "https://gitlab.com/group/repo#ref",
    "git@gitlab.com:group/../repo.git",
    "file:///D:/repo",
    "owner/repo",
  ])
    assert.equal(repositoryLocation(url), null, url);
  assert(
    repositoryMatches(
      {
        id: "1",
        name: "Owner/Repo",
        url: "https://github.com/Owner/Repo",
        defaultBranch: "main",
        private: true,
      },
      "https://github.com/owner/repo.git",
    ),
  );
});

test("the folder placeholder is an absolute path in the shape of the platform being typed on", () => {
  // Desktop reports process.platform; a browser reports navigator.platform or userAgentData's.
  for (const platform of ["win32", "Win32", "Windows"])
    assert.equal(folderPlaceholder(platform), "D:\\projects\\my-app", platform);
  // The folder field takes absolute paths only; it never expands ~.
  for (const platform of ["darwin", "MacIntel", "macOS"])
    assert.equal(folderPlaceholder(platform), "/Users/you/projects/my-app", platform);
  for (const platform of ["linux", "Linux x86_64", "freebsd", ""])
    assert.equal(folderPlaceholder(platform), "/home/you/projects/my-app", platform);
});

test("credential storage messages say what is missing and where tokens live", () => {
  assert.equal(
    credentialStorageMessage({ credentialStorageAvailable: true, credentialStorageIssue: null }),
    null,
  );
  const issue =
    "Install libsecret-tools (secret-tool) and unlock your login keyring to store connection credentials.";
  assert.equal(
    credentialStorageMessage({ credentialStorageAvailable: false, credentialStorageIssue: issue }),
    issue,
  );
  const older = credentialStorageMessage({ credentialStorageAvailable: false }) ?? "";
  assert.match(older, /Restart monitoring/);
  assert.doesNotMatch(older, /Windows/);
  assert.match(credentialStorageLocation("darwin"), /macOS login keychain/);
  assert.match(credentialStorageLocation("linux"), /login keyring \(Secret Service\)/);
  assert.match(credentialStorageLocation("win32"), /DPAPI/);
  assert.doesNotMatch(credentialStorageLocation("freebsd"), /Windows|macOS/);
});
