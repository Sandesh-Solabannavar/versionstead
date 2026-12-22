// Thin entry point: enable Node's V8 compile cache and stdio guards before parsing static ESM imports.
import { dropAppImagePaths } from "./appimage.ts";
import { enableVersionsteadCompileCache, installStdioErrorGuards } from "./process-bootstrap.ts";

installStdioErrorGuards();
dropAppImagePaths();
enableVersionsteadCompileCache();
await import("./coordinator-entry.ts");
