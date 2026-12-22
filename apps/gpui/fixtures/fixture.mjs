// Synthetic evidence that reaches every state the interface draws. The parity tests use it with a
// fixed clock; the mock coordinator serves it to both desktop apps for screenshots and benchmarks.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** @param {number} now @param {{ projects?: number }} [options] extra filler projects, for load tests */
export function fixture(now, { projects: filler = 0 } = {}) {
  const at = (ago) => new Date(now - ago).toISOString();
  const evidence = (ago, changes = {}) => ({
    status: "complete",
    lastAttempt: at(ago),
    lastSuccess: at(ago),
    previousSuccess: at(ago + 6 * HOUR),
    coverage: ["Lockfile dependencies: 24", "Advisories checked: 24 of 24"],
    errors: [],
    ...changes,
  });
  const hex = (text) =>
    [...text]
      .reduce((all, char) => all + char.charCodeAt(0).toString(16), "")
      .padEnd(32, "0")
      .slice(0, 32);
  const dependency = (project, name, resolved, changes = {}) => ({
    id: `${project}-${changes.importer ?? "root"}-${name}`,
    name,
    packageName: name,
    requested: `^${resolved}`,
    requestedRange: `^${resolved}`,
    resolved,
    origin: "registry",
    role: "production",
    importer: ".",
    availableVersion: null,
    latestVersion: resolved,
    versionSource: "npm registry",
    versionStatus: "checked",
    advisoryStatus: "checked",
    advisoryIds: [],
    ...changes,
  });
  const finding = (id, kind, subject, name, changes = {}) => ({
    id,
    kind,
    subjectId: subject,
    subjectLabel: subject === "pc" ? "Workstation" : subject,
    name,
    packageName: name,
    installedVersion: "1.0.0",
    availableVersion: null,
    severity: "info",
    source: kind === "advisory" ? "OSV" : "npm registry",
    description: `${name} finding`,
    advisoryUrl: null,
    detectedAt: at(3 * DAY),
    lastSeenAt: at(25 * MINUTE),
    ...changes,
  });
  const advisory = (id, subject, name, severity, installed, fixed, description, changes = {}) =>
    finding(id, "advisory", subject, name, {
      severity,
      installedVersion: installed,
      availableVersion: fixed,
      description,
      advisoryUrl: `https://osv.dev/vulnerability/${id}`,
      ...changes,
    });
  const update = (id, subject, name, installed, candidate, changes = {}) =>
    finding(id, "update", subject, name, {
      installedVersion: installed,
      availableVersion: candidate,
      description: `${name} ${candidate} is available.`,
      installScript: false,
      candidateDeprecated: null,
      publishedAt: at(20 * DAY),
      license: "MIT",
      provenance: true,
      ...changes,
    });

  const installation = (name, version, changes = {}) => ({
    id: hex(`tool-${name}`),
    name,
    version,
    source: "npm global",
    scope: "user",
    channel: "stable",
    packageId: name,
    manager: "npm",
    rootId: hex("root-npm"),
    origin: "registry",
    updateCheckedAt: at(25 * MINUTE),
    availableVersion: null,
    updateStatus: "current",
    ...changes,
  });
  const vendor = (name, key, version, changes = {}) => {
    const {
      manager: _manager,
      packageId: _packageId,
      origin: _origin,
      ...item
    } = installation(name, version, {
      source: `${name.split(" ")[0]} installer`,
      vendor: key,
      rootId: hex(`root-${key}`),
    });
    return { ...item, ...changes };
  };
  const { origin: _origin, ...systemTool } = installation("node-gyp", "12.1.0", {
    system: { package: "node-gyp", updater: "omarchy" },
    availableVersion: "12.2.0",
    updateStatus: "available",
    source: "pacman",
  });
  const installations = [
    installation("typescript", "6.0.2", { availableVersion: "7.0.2", updateStatus: "available" }),
    installation("eslint", "10.1.0", { availableVersion: "10.4.1", updateStatus: "available" }),
    installation("prettier", "4.0.0"),
    installation("npm", "11.8.0", { availableVersion: "11.8.2", updateStatus: "available" }),
    installation("tslint", "6.1.3"),
    installation("@acme/internal-cli", "2.3.0", {
      origin: "unknown",
      updateStatus: "unknown",
      updateCheckedAt: null,
    }),
    installation("pnpm", "10.14.0", {
      source: "Bun global",
      manager: "bun",
      rootId: hex("root-bun"),
      availableVersion: "11.2.0",
      updateStatus: "available",
    }),
    installation("vercel", "50.1.0", {
      source: "Bun global",
      manager: "bun",
      rootId: hex("root-bun"),
    }),
    vendor("Claude Code", "claude", "2.4.10", {
      availableVersion: "2.4.12",
      updateStatus: "available",
    }),
    vendor("Codex", "codex", "0.98.0"),
    systemTool,
  ].map((item) => ({ ...item, id: item.id }));

  const project = (id, dependencies, changes = {}) => ({
    id,
    name: id,
    path: `/home/dev/projects/${id}`,
    mode: "maintained",
    packageManager: "pnpm",
    manifestPath: `/home/dev/projects/${id}/package.json`,
    lockfilePath: `/home/dev/projects/${id}/pnpm-lock.yaml`,
    inputFingerprint: hex(id).repeat(2),
    git: { branch: "main", commit: hex(id).repeat(2).slice(0, 40), dirty: false },
    evidence: evidence(42 * MINUTE),
    dependencies,
    createdAt: at(60 * DAY),
    ...changes,
  });
  const projects = [
    project(
      "storefront",
      [
        dependency("storefront", "vite", "7.1.0", {
          availableVersion: "7.3.2",
          latestVersion: "8.3.0",
          advisoryIds: ["GHSA-vite-0001", "GHSA-vite-0002"],
        }),
        dependency("storefront", "react", "19.1.0", {
          availableVersion: "19.3.1",
          latestVersion: "19.3.1",
        }),
        dependency("storefront", "zod", "3.25.0", { latestVersion: "4.6.7" }),
        dependency("storefront", "zod", "4.1.0", {
          id: "storefront-web-zod",
          importer: "apps/web",
          availableVersion: "4.6.7",
          latestVersion: "4.6.7",
        }),
        dependency("storefront", "ws", "8.17.0", {
          role: "transitive",
          advisoryIds: ["GHSA-ws-0001"],
        }),
        dependency("storefront", "esbuild", "0.21.5", {
          role: "transitive",
          advisoryIds: ["GHSA-esbuild-01"],
        }),
        dependency("storefront", "request", "2.88.2", { role: "development" }),
        dependency("storefront", "@acme/ui", "1.4.0", {
          origin: "workspace",
          versionStatus: "unsupported",
          advisoryStatus: "unsupported",
          latestVersion: null,
        }),
        dependency("storefront", "lodash", "4.17.20", {
          availableVersion: "4.17.23",
          latestVersion: "4.17.23",
          advisoryIds: ["GHSA-lodash-01"],
        }),
      ],
      {
        pnpmWorkspace: true,
        icon: { kind: "lucide", name: "rocket", color: "violet" },
        git: { branch: "feat/checkout", commit: "4be1c9d27ab3e6f0c1d2", dirty: true },
        actions: [
          {
            id: "dev",
            name: "Start dev server",
            command: "pnpm dev",
            icon: "play",
            shortcut: "ctrl+shift+d",
          },
          {
            id: "test",
            name: "Run tests",
            command: "pnpm test --run",
            icon: "test",
            shortcut: null,
          },
        ],
      },
    ),
    project(
      "api-gateway",
      [
        dependency("api-gateway", "express", "4.19.0", {
          availableVersion: "4.22.1",
          latestVersion: "5.3.0",
          advisoryIds: ["GHSA-express1"],
        }),
        dependency("api-gateway", "react", "18.3.1", { latestVersion: "19.3.1" }),
        dependency("api-gateway", "zod", "4.6.7", { latestVersion: "4.6.7" }),
        dependency("api-gateway", "left-pad", "1.3.0", {
          versionStatus: "failed",
          advisoryStatus: "failed",
          latestVersion: null,
        }),
      ],
      {
        packageManager: "npm",
        path: "acme/api-gateway",
        manifestPath: "package.json",
        lockfilePath: "package-lock.json",
        repository: {
          provider: "github",
          repositoryId: "812",
          name: "acme/api-gateway",
          ref: "main",
          commit: "9f2d1c0b8a7e6d5c4b3a",
          url: "https://github.com/acme/api-gateway",
        },
        evidence: evidence(3 * HOUR, {
          status: "partial",
          errors: ["left-pad: the npm registry did not answer."],
          coverage: ["Lockfile dependencies: 4", "Advisories checked: 3 of 4"],
        }),
      },
    ),
    project(
      "mobile-app",
      [
        dependency("mobile-app", "expo", "54.0.0", {
          availableVersion: "54.0.9",
          latestVersion: "56.0.1",
        }),
        dependency("mobile-app", "react", "19.3.1"),
      ],
      {
        packageManager: "bun",
        lockfilePath: "/home/dev/projects/mobile-app/bun.lock",
        icon: { kind: "monogram", text: "MA", color: "teal" },
      },
    ),
    project(
      "docs-site",
      [dependency("docs-site", "astro", "6.4.0"), dependency("docs-site", "sharp", "0.35.1")],
      {
        mode: "watch",
        icon: { kind: "emoji", emoji: "📚" },
      },
    ),
    project("legacy-admin", [], {
      packageManager: "unknown",
      lockfilePath: null,
      inputFingerprint: null,
      git: undefined,
      evidence: evidence(2 * DAY, {
        status: "failed",
        lastSuccess: null,
        previousSuccess: null,
        coverage: [],
        errors: [
          "No supported lockfile was found. Commit a package-lock.json, pnpm-lock.yaml or bun.lock.",
        ],
      }),
    }),
  ];
  for (let index = 0; index < filler; index++) {
    const id = `service-${String(index + 1).padStart(2, "0")}`;
    projects.push(
      project(
        id,
        Array.from({ length: 200 }, (_, n) =>
          dependency(id, `package-${n}`, `1.${n % 20}.0`, {
            latestVersion: n % 3 ? `1.${n % 20}.0` : `2.${n % 7}.0`,
            availableVersion: n % 5 ? null : `1.${(n % 20) + 1}.0`,
            role: n % 4 ? "production" : "transitive",
          }),
        ),
      ),
    );
  }

  const findings = [
    advisory(
      "GHSA-vite-0001",
      "storefront",
      "vite",
      "critical",
      "7.1.0",
      "7.1.5",
      "vite: server.fs.deny can be bypassed with a crafted URL",
    ),
    advisory(
      "GHSA-vite-0002",
      "storefront",
      "vite",
      "moderate",
      "7.1.0",
      "7.1.12",
      "vite: development server responds to any origin",
    ),
    advisory(
      "GHSA-lodash-01",
      "storefront",
      "lodash",
      "high",
      "4.17.20",
      "4.17.21",
      "lodash: command injection in template",
    ),
    advisory(
      "GHSA-ws-0001",
      "storefront",
      "ws",
      "high",
      "8.17.0",
      "8.17.1",
      "ws: denial of service when handling many HTTP headers",
    ),
    advisory(
      "GHSA-esbuild-01",
      "storefront",
      "esbuild",
      "unknown",
      "0.21.5",
      null,
      "esbuild: any website can send requests to the development server",
    ),
    advisory(
      "GHSA-express1",
      "api-gateway",
      "express",
      "low",
      "4.19.0",
      "4.20.0",
      "express: open redirect in malformed URLs",
      { detectedAt: at(2 * HOUR) },
    ),
    update("u-react", "storefront", "react", "19.1.0", "19.3.1"),
    update("u-zod-major", "storefront", "zod", "3.25.0", "4.6.7", {
      publishedAt: at(9 * HOUR),
      detectedAt: at(40 * MINUTE),
    }),
    update("u-vite", "storefront", "vite", "7.1.0", "7.3.2", {
      installScript: true,
      provenance: undefined,
    }),
    update("u-lodash", "storefront", "lodash", "4.17.20", "4.17.23", {
      license: undefined,
      publishedAt: undefined,
    }),
    update("u-react-18", "api-gateway", "react", "18.3.1", "19.3.1"),
    update("u-expo", "mobile-app", "expo", "54.0.0", "54.0.9", {
      candidateDeprecated: "Use expo@55 instead.",
    }),
    update("u-typescript", "pc", "typescript", "6.0.2", "7.0.2", { source: "npm global" }),
    update("u-eslint", "pc", "eslint", "10.1.0", "10.4.1", {
      source: "npm global",
      publishedAt: at(5 * HOUR),
    }),
    update("u-npm", "pc", "npm", "11.8.0", "11.8.2", { source: "npm global" }),
    update("u-pnpm", "pc", "pnpm", "10.14.0", "11.2.0", {
      source: "Bun global",
      installScript: true,
    }),
    update("u-claude", "pc", "Claude Code", "2.4.10", "2.4.12", {
      source: "Claude installer",
      packageName: null,
    }),
    finding("l-node", "lifecycle", "pc", "Node.js 22", {
      packageName: null,
      installedVersion: "22.21.0",
      severity: "low",
      source: "endoflife.date",
      description: "Node.js 22 is out of active support.",
      effectiveDate: at(60 * DAY).slice(0, 10),
    }),
    finding("l-tslint", "lifecycle", "pc", "tslint", {
      installedVersion: "6.1.3",
      severity: "low",
      description: "TSLint has been deprecated in favor of ESLint.",
    }),
    finding("l-request", "lifecycle", "storefront", "request", {
      installedVersion: "2.88.2",
      severity: "low",
      description:
        "request has been deprecated, see https://github.com/request/request/issues/3142",
    }),
    finding("l-eol", "lifecycle", "mobile-app", "Node.js 18", {
      packageName: null,
      installedVersion: "18",
      severity: "high",
      source: "endoflife.date",
      description: "Node.js 18 reached end of life.",
      effectiveDate: "2025-04-30",
    }),
    finding("c-gateway", "coverage", "api-gateway", "Incomplete dependency check", {
      packageName: null,
      installedVersion: null,
      severity: "moderate",
      source: "Versionstead",
      description: "left-pad: the npm registry did not answer.",
    }),
    finding("c-legacy", "coverage", "legacy-admin", "Project scan failed", {
      packageName: null,
      installedVersion: null,
      severity: "moderate",
      source: "Versionstead",
      description:
        "No supported lockfile was found. Commit a package-lock.json, pnpm-lock.yaml or bun.lock.",
    }),
    update("u-express-snoozed", "api-gateway", "express", "4.19.0", "4.22.1", { ruleId: "rule-1" }),
  ];
  const resolved = (item, ago) => ({ ...item, resolvedAt: at(ago) });
  const scans = [];
  const targets = [
    ["pc", "Workstation", "pc", 6 * HOUR, 25 * MINUTE],
    ...projects
      .slice(0, 5)
      .map(({ id }, index) => [id, id, "project", HOUR, 42 * MINUTE + index * 7 * MINUTE]),
  ];
  for (const [targetId, targetLabel, kind, every, first] of targets)
    for (let run = 0; run < (kind === "pc" ? 4 : 12); run++) {
      const started = first + run * every;
      const failed = targetId === "legacy-admin" || (targetId === "docs-site" && run === 2);
      const partial = targetId === "api-gateway" || (targetId === "storefront" && run === 4);
      scans.push({
        id: `scan-${targetId}-${run}`,
        targetId,
        targetLabel,
        kind,
        startedAt: at(started),
        finishedAt: at(started - 14_000),
        status: failed ? "failed" : partial ? "partial" : "complete",
        coverage: failed ? [] : ["Lockfile dependencies: 24"],
        errors: failed
          ? ["No supported lockfile was found."]
          : partial
            ? ["left-pad: the npm registry did not answer."]
            : [],
        ...(targetId === "mobile-app" && run === 1
          ? { cancelled: true, status: "failed", errors: ["Cancelled by you"] }
          : {}),
      });
    }
  scans.sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  const monitoring = {
    protocolVersion: 1,
    features: "settings-repositories-connections-v10",
    runtime: {
      startedAt: at(9 * HOUR),
      mode: "interactive",
      host: "session",
      platform: "linux",
      packaged: false,
      nextScanAt: new Date(now + 18 * MINUTE).toISOString(),
    },
    device: { id: "pc", label: "Workstation", platform: "linux" },
    settings: {
      paused: false,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 60,
      notifyNewFindings: true,
      releaseCooldownDays: 3,
      useDepsDev: true,
      notificationScope: "all",
      notifyWatchOnly: false,
      quietHours: { start: "22:00", end: "07:00" },
      digestAt: null,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      managers: [
        {
          manager: "npm",
          status: "detected",
          version: "11.8.0",
          root: "/home/dev/.local/lib/node_modules",
          registry: "public",
          blockedScopes: ["@acme"],
          checkedAt: at(25 * MINUTE),
          error: null,
          nodeVersion: "22.21.0",
        },
        {
          manager: "bun",
          status: "detected",
          version: "1.4.2",
          root: "/home/dev/.bun/install/global/node_modules",
          registry: "public",
          blockedScopes: [],
          checkedAt: at(25 * MINUTE),
          error: null,
        },
      ],
      evidence: evidence(25 * MINUTE, {
        coverage: ["npm global tools: 7", "Bun global tools: 2", "Vendor tools: 2"],
      }),
      updateEvidence: evidence(25 * MINUTE, { coverage: ["Versions checked: 10 of 11"] }),
      installations,
    },
    projects: projects.map((item) => JSON.parse(JSON.stringify(item))),
    findings: findings.map((item) => JSON.parse(JSON.stringify(item))),
    findingRules: [
      {
        id: "rule-1",
        scope: { subjectId: "api-gateway", kind: "update", packageName: "express" },
        mode: "snooze",
        until: new Date(now + 20 * DAY).toISOString(),
        createdAt: at(10 * DAY),
      },
    ],
    resolvedFindings: [
      resolved(
        advisory(
          "GHSA-axios-01",
          "storefront",
          "axios",
          "high",
          "1.7.0",
          "1.7.4",
          "axios: server-side request forgery",
        ),
        5 * HOUR,
      ),
      resolved(update("u-old", "docs-site", "astro", "6.3.0", "6.4.0"), 2 * DAY),
    ],
    history: scans.slice(0, 200),
    notifications: [],
    notificationsWaiting: 0,
    notificationSummary: null,
    notificationNextAt: null,
    scanProgress: { active: null, queued: [] },
  };

  const peer = {
    ...monitoring,
    device: { id: "laptop", label: "Travel laptop", platform: "win32" },
    runtime: { ...monitoring.runtime, platform: "win32", host: "boot-task", mode: "background" },
    projects: monitoring.projects.slice(2, 4),
    findings: monitoring.findings.filter(({ subjectId }) =>
      ["pc", "mobile-app", "docs-site"].includes(subjectId),
    ),
    findingRules: undefined,
    resolvedFindings: undefined,
    history: [],
  };
  const digest = "ab".repeat(32);
  const checked = at(20_000);
  const tool = (version) => ({ available: version !== null, version });
  const application = {
    localOrigin: "https://192.168.1.20:4319",
    preferences: {
      gitEnabled: true,
      automaticRepositoryScans: true,
      automaticAppUpdateChecks: true,
    },
    providers: [
      { kind: "github", enabled: true, account: "acme-dev", checkedAt: checked, error: null },
      { kind: "gitlab", enabled: false, account: null, checkedAt: null, error: null },
    ],
    tools: {
      git: tool("2.52.0"),
      github: tool("2.85.0"),
      gitlab: tool(null),
      tailscale: tool("1.92.1"),
      ssh: tool("OpenSSH_10.2"),
    },
    networkAddresses: ["192.168.1.20", "100.90.12.4"],
    tailscale: {
      running: true,
      ip: "100.90.12.4",
      dnsName: "workstation.tail1234.ts.net",
      error: null,
    },
    credentialStorageAvailable: true,
    credentialStorageIssue: null,
    sharing: {
      enabled: true,
      address: "192.168.1.20",
      port: 4319,
      fingerprint: "cd".repeat(32),
      error: null,
      notice: null,
      clients: [
        {
          id: "client-1",
          label: "Studio Mac",
          deviceId: "9f2d1c0b-8a7e-4d5c-8b3a-1234567890ab",
          createdAt: at(12 * DAY),
          canUpdate: true,
        },
      ],
    },
    computers: [
      {
        id: "laptop",
        label: "Travel laptop",
        origin: "https://192.168.1.31:4319",
        fingerprint: "ef".repeat(32),
        deviceId: "1f2d1c0b-8a7e-4d5c-8b3a-1234567890ab",
        checkedAt: checked,
        error: null,
        snapshotDigest: digest,
        enabled: true,
      },
      {
        id: "studio",
        label: "Studio Mac",
        origin: "https://100.90.12.9:4319",
        fingerprint: "12".repeat(32),
        deviceId: "2f2d1c0b-8a7e-4d5c-8b3a-1234567890ab",
        checkedAt: at(3 * HOUR),
        error: "The computer did not answer.",
        snapshotDigest: null,
        enabled: true,
        ssh: { host: "studio", username: "dev", port: 22 },
      },
    ],
    update: {
      status: "available",
      currentVersion: "0.4.16",
      latestVersion: "0.4.17",
      releaseUrl: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.17",
      notes:
        "## Added\n\n- Update the Linux AppImage from inside the app.\n- `versionstead mcp` reads findings.\n\n## Fixed\n\n- A paired PC no longer shows twice.",
      checkedAt: at(2 * HOUR),
      error: null,
    },
  };
  return {
    monitoring: JSON.parse(JSON.stringify(monitoring)),
    application: JSON.parse(JSON.stringify(application)),
    computers: {
      laptop: JSON.parse(
        JSON.stringify({ snapshotDigest: digest, checkedAt: checked, error: null, snapshot: peer }),
      ),
      studio: {
        snapshotDigest: null,
        checkedAt: at(3 * HOUR),
        error: "The computer did not answer.",
        snapshot: null,
      },
    },
  };
}
