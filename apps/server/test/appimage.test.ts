import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { appImageScript, dropAppImagePaths, ownAppImage } from "../dist/appimage.js";

const mount = "/tmp/.mount_VersioAAA";
const image = "/home/o/Versionstead-x86_64.AppImage";
const exe = `${mount}/versionstead-desktop`;

test("only a process that runs from the mount belongs to the AppImage", () => {
  assert.equal(ownAppImage({ APPIMAGE: image, APPDIR: mount }, exe), image);
  assert.equal(ownAppImage({ APPIMAGE: image, APPDIR: `${mount}/` }, exe), image);
  // A checkout or .deb started from another app's AppImage inherits its variables.
  assert.equal(ownAppImage({ APPIMAGE: image, APPDIR: mount }, "/usr/bin/node"), null);
  assert.equal(ownAppImage({ APPIMAGE: image, APPDIR: mount }, `${mount}2/app`), null);
  assert.equal(ownAppImage({}, exe), null);
});

test("the mount's folders leave the environment and the owner's stay", () => {
  const env: NodeJS.ProcessEnv = {
    APPIMAGE: image,
    APPDIR: mount,
    PATH: `${mount}:${mount}/usr/sbin:/usr/bin:/home/o/.local/bin`,
    LD_LIBRARY_PATH: `${mount}/usr/lib`,
  };
  dropAppImagePaths(env, exe);
  assert.deepEqual(env, {
    APPIMAGE: image,
    APPDIR: mount,
    PATH: "/usr/bin:/home/o/.local/bin",
  });
  const foreign = { APPIMAGE: image, APPDIR: mount, PATH: `${mount}:/usr/bin` };
  dropAppImagePaths(foreign, "/usr/bin/node");
  assert.equal(foreign.PATH, `${mount}:/usr/bin`);
});

// An AppImage runs only on Linux; the loader's import() takes a POSIX path, not a Windows drive.
const posixOnly = { skip: process.platform === "win32" };
test(
  "the loader runs a script of this run's mount with only its own arguments",
  posixOnly,
  async (t) => {
    const appDir = await mkdtemp(join(tmpdir(), "vs-appimage-"));
    t.after(() => rm(appDir, { recursive: true, force: true }));
    const folder = join(appDir, "resources", "app", "scripts");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "echo.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [...appImageScript("scripts/echo.mjs"), "--data-dir", "/a b"],
      { env: { ...process.env, APPDIR: appDir } },
    );
    assert.deepEqual(JSON.parse(stdout), ["--data-dir", "/a b"]);
  },
);
