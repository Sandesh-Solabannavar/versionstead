import assert from "node:assert/strict";
import { test } from "node:test";
import { appPage } from "./window-page.mjs";

test("the smokes talk only to the app's own page, on the loopback port they opened", () => {
  const socket = "ws://127.0.0.1:9301/devtools/page/AB12";
  const page = { type: "page", url: "versionstead://app/", webSocketDebuggerUrl: socket };
  assert.equal(appPage([page], 9301), socket);
  assert.equal(appPage([{ ...page, url: "versionstead://app/settings#updates" }], 9301), socket);
  assert.equal(
    appPage(
      [{ type: "page", url: "devtools://devtools/x", webSocketDebuggerUrl: socket }, page],
      9301,
    ),
    socket,
  );
  for (const other of [
    { ...page, url: "https://example.com/" },
    { ...page, url: "versionstead://application/" },
    { ...page, type: "service_worker" },
    { ...page, webSocketDebuggerUrl: "ws://203.0.113.5:9301/devtools/page/AB12" },
    { ...page, webSocketDebuggerUrl: "ws://127.0.0.1:9302/devtools/page/AB12" },
    { ...page, webSocketDebuggerUrl: undefined },
    null,
  ])
    assert.equal(appPage([other], 9301), null);
  assert.equal(appPage({ message: "not a list" }, 9301), null);
});
