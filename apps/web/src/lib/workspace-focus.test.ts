import assert from "node:assert/strict";
import test from "node:test";
import {
  neighborAfterRemoval,
  nextWorkspaceArea,
  shouldRecoverRowFocus,
  workspaceAreaProps,
} from "./workspace-focus.ts";

test("nextWorkspaceArea cycles forward and backward in order and wraps cleanly", () => {
  const areas = [
    { name: "content", order: 2 },
    { name: "titlebar", order: 0 },
    { name: "sidebar", order: 1 },
  ];
  assert.equal(nextWorkspaceArea(areas, undefined, 1)?.name, "titlebar");
  assert.equal(nextWorkspaceArea(areas, undefined, -1)?.name, "content");
  assert.equal(nextWorkspaceArea(areas, "titlebar", 1)?.name, "sidebar");
  assert.equal(nextWorkspaceArea(areas, "sidebar", 1)?.name, "content");
  assert.equal(nextWorkspaceArea(areas, "content", 1)?.name, "titlebar");
  assert.equal(nextWorkspaceArea(areas, "titlebar", -1)?.name, "content");
  assert.equal(nextWorkspaceArea([], "content", 1), null);
});

test("neighborAfterRemoval chooses next row, falls back to previous at end, and returns null when empty", () => {
  assert.equal(neighborAfterRemoval(["a", "c", "d"], 1), "c");
  assert.equal(neighborAfterRemoval(["a", "b"], 2), "b");
  assert.equal(neighborAfterRemoval(["only"], 0), "only");
  assert.equal(neighborAfterRemoval([], 0), null);
});

test("workspaceAreaProps returns expected landmark attributes", () => {
  assert.deepEqual(workspaceAreaProps("sidebar", 1), {
    "data-workspace-area": "sidebar",
    "data-workspace-order": 1,
    tabIndex: -1,
  });
});

test("shouldRecoverRowFocus allows body/null recovery and never steals focus from unrelated controls", () => {
  const body = {} as HTMLElement;
  assert.equal(shouldRecoverRowFocus({ activeElement: null, body }, "f-1"), true);
  assert.equal(shouldRecoverRowFocus({ activeElement: body, body }, "f-1"), true);
  const unrelatedInput = {} as HTMLElement;
  assert.equal(shouldRecoverRowFocus({ activeElement: unrelatedInput, body }, "f-1"), false);
});
