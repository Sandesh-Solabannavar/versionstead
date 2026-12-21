import assert from "node:assert/strict";
import test from "node:test";
import { markFill, toolMark, toolMarks } from "./tool-marks.ts";

test("a mark goes only to its exact package, and each package has one", () => {
  assert.equal(toolMark("typescript")?.title, "TypeScript");
  assert.equal(toolMark("@angular/cli")?.title, "Angular");
  for (const name of ["typescript-helper", "Typescript", "@acme/typescript", "", undefined])
    assert.equal(toolMark(name), undefined);
  const packages = toolMarks.flatMap((mark) => mark.packages);
  assert.equal(new Set(packages).size, packages.length);
});

test("a mark keeps its brand color unless the theme's tile would hide it", () => {
  assert.equal(markFill("#3178c6"), "light-dark(#3178c6, #3178c6)");
  assert.equal(markFill("#000000"), "light-dark(#000000, var(--foreground))");
  assert.equal(markFill("#f7df1e"), "light-dark(var(--foreground), #f7df1e)");
});
