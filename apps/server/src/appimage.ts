import { posix } from "node:path";

type Env = NodeJS.ProcessEnv;

/** The mount this process runs from. APPIMAGE alone can come from another app that started this one. */
function ownMount(env: Env, execPath: string): string | null {
  const mount = env.APPDIR?.replace(/\/+$/, "");
  return env.APPIMAGE && posix.isAbsolute(env.APPIMAGE) && mount && execPath.startsWith(`${mount}/`)
    ? mount
    : null;
}

/** The AppImage file this process runs from, or null. */
export const ownAppImage = (env: Env = process.env, execPath: string = process.execPath) =>
  ownMount(env, execPath) === null ? null : (env.APPIMAGE as string);

/** Splices the marker and the script's relative path out of argv, then runs that script. Scripts that use
 * parseArgs must pass it process.argv.slice(2): after -e, Node's default also takes the script's path. */
export const APPIMAGE_LOADER =
  "process.argv.splice(1,2,process.env.APPDIR+'/resources/app/'+process.argv[2]);import(process.argv[1])";

/**
 * Arguments that make an AppImage started with ELECTRON_RUN_AS_NODE=1 run one of its own scripts. Each
 * run mounts at a new path, so only the AppImage knows it. AppRun puts --no-sandbox first where user
 * namespaces are blocked, which Node refuses, unless the arguments already hold one.
 */
export const appImageScript = (script: string) => [
  "-e",
  APPIMAGE_LOADER,
  "--",
  "--no-sandbox",
  script,
];

/** Takes AppRun's additions out of the environment, so the tools this process starts never load the
 * mount's libraries. */
export function dropAppImagePaths(env: Env = process.env, execPath: string = process.execPath) {
  const mount = ownMount(env, execPath);
  if (mount === null) return;
  for (const name of ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"]) {
    if (env[name] === undefined) continue;
    const kept = env[name]
      .split(":")
      .filter((entry) => entry && entry !== mount && !entry.startsWith(`${mount}/`));
    if (kept.length) env[name] = kept.join(":");
    else delete env[name];
  }
}
