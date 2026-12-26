import assert from "node:assert/strict";
import test from "node:test";
import { desktopPath } from "./desktop-path.ts";

test("the desktop app can send this window only to a path inside the app", () => {
  for (const path of ["/", "/?filter=all", "/projects?project=shop", "/#updates"])
    assert.equal(desktopPath(path), path);
  for (const wrong of [
    "https://example.com/",
    "//example.com/x",
    "/\\example.com",
    "projects",
    "",
    "javascript:alert(1)",
    `/${"a".repeat(2001)}`,
    7,
    null,
    { path: "/" },
  ])
    assert.equal(desktopPath(wrong), null);
});
