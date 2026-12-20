import assert from "node:assert/strict";
import test from "node:test";
import {
  allPrivateNetworkAddresses,
  filterNetworkAddresses,
} from "../dist/adapters/paired-computers.js";
import {
  classifyTailscaleStderr,
  parseTailscaleStatus,
  probeTailscaleStatus,
} from "../dist/adapters/tailscale.js";

test("filterNetworkAddresses drops container/VM bridges while keeping real LAN, vEthernet External Switch, Linux bridge0, and Tailscale", () => {
  const mk = (address: string, internal = false) => ({
    address,
    netmask: "255.255.255.0",
    family: "IPv4" as const,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  });
  const interfaces = {
    lo: [mk("127.0.0.1", true)],
    docker0: [mk("172.17.0.1")],
    "br-0123456789ab": [mk("172.18.0.1")],
    veth9a8b7c: [mk("172.19.0.2")],
    "vEthernet (WSL)": [mk("172.24.0.1")],
    "vEthernet (Default Switch)": [mk("172.25.0.1")],
    "vEthernet (External Switch)": [mk("192.168.1.50")],
    bridge0: [mk("192.168.1.60")],
    vmnet8: [mk("192.168.122.1")],
    vboxnet0: [mk("192.168.56.1")],
    eth0: [mk("192.168.1.42")],
    tailscale0: [mk("100.100.10.5")],
    utun4: [mk("100.64.2.9")],
  };
  assert.deepEqual(filterNetworkAddresses(interfaces, "linux"), [
    "192.168.1.50",
    "192.168.1.60",
    "192.168.1.42",
    "100.100.10.5",
    "100.64.2.9",
  ]);
  // On macOS, bridge0 is a virtual/Thunderbolt bridge and excluded from suggestions.
  assert.equal(filterNetworkAddresses(interfaces, "darwin").includes("192.168.1.60"), false);
  // Validation allows any real private interface address assigned to the host.
  assert.equal(allPrivateNetworkAddresses(interfaces).includes("172.17.0.1"), true);
  assert.equal(allPrivateNetworkAddresses(interfaces).includes("192.168.1.50"), true);
});

test("parseTailscaleStatus extracts BackendState, Tailscale CGNAT IPv4, and DNSName", () => {
  const running = parseTailscaleStatus(
    JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: "studio.tail1234.ts.net.",
        TailscaleIPs: ["fd7a:115c:a1e0::1", "100.88.1.2"],
      },
    }),
  );
  assert.deepEqual(running, {
    running: true,
    ip: "100.88.1.2",
    dnsName: "studio.tail1234.ts.net",
    error: null,
  });

  const loggedOut = parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", Self: {} }));
  assert.equal(loggedOut.running, false);
  assert.equal(loggedOut.ip, null);
  assert.match(loggedOut.error ?? "", /Sign in to Tailscale/);
});

test("classifyTailscaleStderr maps errors to safe fixed text and never echoes auth keys", () => {
  const msg = classifyTailscaleStderr(
    "failed to connect to local tailscaled with tskey-auth-k1234567890-secret",
  );
  assert.match(msg, /not running/);
  assert.doesNotMatch(msg, /tskey-/);
});

test("probeTailscaleStatus passes --peers=false and parses CLI output", async () => {
  assert.equal(await probeTailscaleStatus({ executable: null }), null);
  let seenArgs: string[] = [];
  const status = await probeTailscaleStatus({
    executable: "/usr/bin/tailscale",
    run: async (_exe, args) => {
      seenArgs = args;
      return {
        code: 0,
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: { DNSName: "dev.tail.ts.net.", TailscaleIPs: ["100.70.3.4"] },
        }),
        stderr: "",
      };
    },
  });
  assert.deepEqual(seenArgs, ["status", "--json", "--peers=false"]);
  assert.equal(status?.running, true);
  assert.equal(status?.ip, "100.70.3.4");
});
