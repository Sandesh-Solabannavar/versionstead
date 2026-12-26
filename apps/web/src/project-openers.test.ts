import assert from "node:assert/strict";
import test from "node:test";
import { openerChoices, readOpener, saveOpener } from "./project-openers.ts";

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("each platform offers the editors and terminals its desktop app can open", () => {
  assert.deepEqual(openerChoices("editor", "linux")?.slice(0, 2), [
    { value: "automatic", label: "Automatic" },
    { value: "code", label: "VS Code" },
  ]);
  assert.deepEqual(openerChoices("editor", "darwin"), openerChoices("editor", "linux"));
  assert(openerChoices("terminal", "linux")!.some((choice) => choice.value === "ghostty"));
  assert(openerChoices("terminal", "darwin")!.some((choice) => choice.value === "iTerm"));
  // Windows opens Windows PowerShell and has no editor entry yet; a browser has no desktop app.
  for (const platform of ["win32", undefined])
    for (const kind of ["editor", "terminal"] as const)
      assert.equal(openerChoices(kind, platform), null);
});

test("a saved choice is read back only while this platform still offers it", () => {
  const store = storage();
  assert.equal(readOpener("editor", "linux", store), undefined);
  saveOpener("editor", "zed", store);
  saveOpener("terminal", "iTerm", store);
  assert.equal(readOpener("editor", "linux", store), "zed");
  assert.equal(readOpener("terminal", "darwin", store), "iTerm");
  assert.equal(readOpener("terminal", "linux", store), undefined, "another platform's terminal");
  assert.equal(readOpener("editor", "win32", store), undefined);
  saveOpener("editor", "automatic", store);
  assert.equal(readOpener("editor", "linux", store), undefined, "Automatic again");
  assert.equal(
    readOpener("editor", "linux", storage({ "versionstead.open-editor": "rm" })),
    undefined,
  );
});
