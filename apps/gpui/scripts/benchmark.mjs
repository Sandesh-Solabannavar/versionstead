// Measures the Electron and the GPUI desktop side by side: each alone in the same headless Wayland
// session, on the same synthetic evidence. Needs sway, grim, wtype and a D-Bus daemon, a built
// workspace (`pnpm build`) and `cargo build --release`.
// Usage: node apps/gpui/scripts/benchmark.mjs [--runs 7] [--idle 60] [--projects 300] > result.json
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const option = (name, value) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? value : Number(process.argv[at + 1]);
};
const runs = option("runs", 7);
const idleSeconds = option("idle", 60);
const manyProjects = option("projects", 300);
const root = resolve(import.meta.dirname, "../../..");
// Not in /tmp, which is often memory and would count against the applications.
mkdirSync(join(homedir(), ".cache"), { recursive: true });
const lab = mkdtempSync(join(homedir(), ".cache/versionstead-bench-"));
const socket = mkdtempSync("/tmp/vbench-");
chmodSync(socket, 0o700);
const run = promisify(execFile);
const ticks = Number(execFileSync("getconf", ["CLK_TCK"]));

const apps = {
  electron: [
    join(root, "apps/desktop/node_modules/electron/dist/electron"),
    "apps/desktop",
    "--ozone-platform=wayland",
  ],
  gpui: [join(root, "apps/gpui/target/release/versionstead-gpui")],
};

const env = { ...process.env, XDG_RUNTIME_DIR: socket };
for (const name of ["WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "SWAYSOCK"])
  delete env[name];
writeFileSync(
  join(lab, "sway.conf"),
  `output HEADLESS-1 mode 1280x860@60Hz bg #203040 solid_color
default_border none
xwayland disable
exec sh -c 'echo "$WAYLAND_DISPLAY $SWAYSOCK $DBUS_SESSION_BUS_ADDRESS" > ${lab}/env'
`,
);
const sway = spawn("dbus-run-session", ["--", "sway", "-c", join(lab, "sway.conf")], {
  env: { ...env, WLR_BACKENDS: "headless", WLR_LIBINPUT_NO_DEVICES: "1" },
  stdio: "ignore",
  detached: true,
});
process.on("exit", () => {
  for (const child of [sway, mock])
    if (child?.pid)
      try {
        process.kill(-child.pid);
      } catch {}
  rmSync(lab, { recursive: true, force: true });
  rmSync(socket, { recursive: true, force: true });
});
for (let i = 0; !env.SWAYSOCK; i++) {
  if (i > 100) throw new Error("The headless desktop did not start.");
  await sleep(100);
  try {
    [env.WAYLAND_DISPLAY, env.SWAYSOCK, env.DBUS_SESSION_BUS_ADDRESS] = readFileSync(
      join(lab, "env"),
      "utf8",
    )
      .trim()
      .split(" ");
  } catch {}
}

let mock = null;
let data = "";
let step = 0;
async function serve(...flags) {
  if (mock) process.kill(-mock.pid);
  data = join(lab, `data-${step++}`);
  mkdirSync(data, { mode: 0o700 });
  mock = spawn(
    process.execPath,
    [join(root, "apps/gpui/fixtures/mock-coordinator.mjs"), data, ...flags],
    {
      stdio: "ignore",
      detached: true,
    },
  );
  await sleep(1500);
}

const processes = () =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const fields = readFileSync(`/proc/${pid}/stat`, "utf8")
          .replace(/^.*\) /s, "")
          .split(" ");
        return [
          {
            pid: Number(pid),
            parent: Number(fields[1]),
            cpu: Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]),
          },
        ];
      } catch {
        return [];
      }
    });
function tree(pid) {
  const all = processes();
  const found = all.filter((item) => item.pid === pid);
  for (const item of found) found.push(...all.filter((child) => child.parent === item.pid));
  return found;
}
const cpuSeconds = (pid) => tree(pid).reduce((sum, item) => sum + item.cpu, 0) / ticks;
/** PSS shares each common page among its users, so processes add up. GPU buffers are counted apart. */
function memory(pid) {
  let pss = 0,
    uss = 0,
    gpu = 0;
  const seen = new Set();
  const found = tree(pid);
  for (const item of found) {
    try {
      const text = readFileSync(`/proc/${item.pid}/smaps_rollup`, "utf8");
      const kb = (name) => Number(new RegExp(`^${name}: +(\\d+)`, "m").exec(text)?.[1] ?? 0);
      pss += kb("Pss");
      uss += kb("Private_Clean") + kb("Private_Dirty");
      for (const fd of readdirSync(`/proc/${item.pid}/fdinfo`)) {
        const info = readFileSync(`/proc/${item.pid}/fdinfo/${fd}`, "utf8");
        const client = /drm-client-id:\s+(\d+)/.exec(info)?.[1];
        if (!client || seen.has(client)) continue;
        seen.add(client);
        gpu += Number(/drm-total-system0?:\s+(\d+) KiB/.exec(info)?.[1] ?? 0);
      }
    } catch {}
  }
  const mb = (value) => Math.round(value / 102.4) / 10;
  return { pssMb: mb(pss), ussMb: mb(uss), gpuBuffersMb: mb(gpu), processes: found.length };
}

const shot = async () =>
  (await run("grim", ["-t", "ppm", "-"], { env, encoding: "buffer", maxBuffer: 64e6 })).stdout;
/** The share of bytes that match, sampled: relative times and a caret may differ. */
function same(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let equal = 0,
    count = 0;
  for (let i = 0; i < a.length; i += 7, count++) if (Math.abs(a[i] - b[i]) < 8) equal++;
  return equal / count;
}
const windows = async () => {
  const text = (await run("swaymsg", ["-t", "get_tree"], { env })).stdout;
  return (text.match(/"app_id": "versionstead/g) ?? []).length;
};
async function launch(app, user, ...extra) {
  const folder = join(lab, user);
  mkdirSync(folder, { recursive: true });
  const [program, ...args] = apps[app];
  const started = performance.now();
  const child = spawn(program, [...args, ...extra], {
    cwd: root,
    env: { ...env, VERSIONSTEAD_DATA_DIR: data, VERSIONSTEAD_USER_DATA: folder },
    stdio: "ignore",
    detached: true,
  });
  return { child, started };
}
async function stop(child) {
  const gone = new Promise((done) => child.once("exit", done));
  const all = tree(child.pid);
  child.kill("SIGTERM");
  await Promise.race([gone, sleep(4000)]);
  for (const { pid } of all)
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  await sleep(700);
}

/** Time from starting the program to its window, and to the finished first page on screen. */
async function startup(app) {
  const times = [];
  const warm = await launch(app, app);
  await sleep(12_000);
  const reference = await shot();
  await stop(warm.child);
  for (let i = 0; i < runs; i++) {
    const { child, started } = await launch(app, app);
    let window = 0,
      page = 0;
    while (!page && performance.now() - started < 20_000) {
      if (!window && (await windows())) window = performance.now() - started;
      const at = performance.now();
      if (window && same(await shot(), reference) > 0.985) page = at - started;
    }
    times.push({ windowMs: Math.round(window), pageMs: Math.round(page) });
    const cpu = cpuSeconds(child.pid);
    times.at(-1).cpuSeconds = Math.round(cpu * 100) / 100;
    await stop(child);
  }
  return times;
}
async function use(app) {
  const { child } = await launch(app, app);
  await sleep(15_000);
  const result = { afterStart: memory(child.pid) };
  let before = cpuSeconds(child.pid);
  await sleep(idleSeconds * 1000);
  result.idleCpuPercent = percent(cpuSeconds(child.pid) - before, idleSeconds);
  // Each switch settles before the next: Projects, Background service, Needs attention. Chromium does not
  // take Ctrl+2 (This PC) from wtype's keyboard, so neither application is sent it.
  const visits = 42;
  const keys = Array.from({ length: visits }, (_, i) => [
    "-k",
    ["3", "4", "1"][i % 3],
    "-s",
    "300",
  ]).flat();
  await run("wtype", ["-M", "ctrl", "-s", "500", "-k", "1", "-s", "300", "-m", "ctrl"], { env });
  before = cpuSeconds(child.pid);
  await run("wtype", ["-s", "300", "-M", "ctrl", ...keys, "-m", "ctrl"], { env });
  await sleep(1000);
  result.cpuMsPerPageSwitch = Math.round(((cpuSeconds(child.pid) - before) * 1000) / visits);
  result.lastPage = await shot().then((image) => image.length > 0);
  await sleep(5000);
  result.afterUse = memory(child.pid);
  // Closing the window leaves both applications in the tray.
  await run("swaymsg", ['[app_id="^versionstead"] kill'], { env });
  await sleep(10_000);
  result.windowsInTray = await windows();
  result.inTray = memory(child.pid);
  before = cpuSeconds(child.pid);
  await sleep(idleSeconds * 1000);
  result.trayCpuPercent = percent(cpuSeconds(child.pid) - before, idleSeconds);
  await stop(child);
  return result;
}
async function scanning(app) {
  const { child } = await launch(app, app);
  await sleep(10_000);
  const before = cpuSeconds(child.pid);
  await sleep(30_000);
  const result = percent(cpuSeconds(child.pid) - before, 30);
  await stop(child);
  return result;
}
const percent = (seconds, of) => Math.round((seconds / of) * 10_000) / 100;

const result = {};
for (const app of Object.keys(apps)) result[app] = {};
const say = (text) => process.stderr.write(`${text}\n`);
await serve();
for (const app of Object.keys(apps)) {
  say(`${app}: start`);
  result[app].startup = await startup(app);
  say(`${app}: use`);
  result[app].use = await use(app);
}
await serve("--projects", String(manyProjects));
for (const app of Object.keys(apps)) {
  say(`${app}: ${manyProjects} projects`);
  result[app].startupMany = await startup(app);
  const { child } = await launch(app, app);
  await sleep(15_000);
  result[app].memoryMany = memory(child.pid);
  await stop(child);
}
await serve("--scanning");
for (const app of Object.keys(apps)) {
  say(`${app}: scan`);
  result[app].scanCpuPercent = await scanning(app);
}
console.log(JSON.stringify(result, null, 2));
process.exit(0);
