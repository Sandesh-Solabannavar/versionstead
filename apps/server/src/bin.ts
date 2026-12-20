// Thin entry point: enable Node's V8 compile cache and stdio guards before parsing static ESM imports.
import { enableVersionsteadCompileCache, installStdioErrorGuards } from "./process-bootstrap.ts";

installStdioErrorGuards();
enableVersionsteadCompileCache();
await import("./coordinator-entry.ts");
