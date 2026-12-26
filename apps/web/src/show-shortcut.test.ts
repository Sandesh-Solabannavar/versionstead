import assert from "node:assert/strict";
import test from "node:test";
import { showShortcutNote } from "./show-shortcut.ts";

test("the shortcut row says what the keys do, and why they do nothing when they cannot", () => {
  const on = { available: true, enabled: true, registered: true };
  assert.equal(
    showShortcutNote(on, false),
    "Ctrl+Alt+Shift+V shows this window from any application.",
  );
  assert.match(
    showShortcutNote({ ...on, enabled: false, registered: false }, true),
    /^⌃⌥⇧⌘V|^⌥⇧⌘V/,
  );
  assert.match(
    showShortcutNote({ ...on, registered: false }, false),
    /Another application holds Ctrl\+Alt\+Shift\+V, so it does nothing now\./,
  );
  assert.match(
    showShortcutNote({ available: false, enabled: false, registered: false }, false),
    /Wayland session.*versionstead open/,
  );
});
