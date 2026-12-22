// Thin entry point: enable Node's V8 compile cache and stdio guards before parsing Electron/server imports.
import { dropAppImagePaths } from "@versionstead/server/appimage";
import {
  enableVersionsteadCompileCache,
  installStdioErrorGuards,
} from "@versionstead/server/process-bootstrap";

installStdioErrorGuards();
dropAppImagePaths();
enableVersionsteadCompileCache();
await import("./main.js");
