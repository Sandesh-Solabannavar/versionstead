import assert from "node:assert/strict";
import { test } from "node:test";
import { smokeProblems } from "../scripts/smoke-verdict.mjs";

const passed = {
  finished: true,
  connected: true,
  nativeFolderBridge: true,
  nativeCancelScan: "cancelled",
  nativeUpdateAll: "declined",
  nativeGroupedProjects: true,
  nativeEvidenceSheet: true,
  nativeUpgradeCommands: true,
  nativeVersionDrift: true,
};

test("the desktop smoke passes only on the outcomes it measured", () => {
  assert.deepEqual(smokeProblems(passed, true), []);
  for (const updateAll of ["no-updates", "updated"])
    assert.deepEqual(smokeProblems({ ...passed, nativeUpdateAll: updateAll }, true), []);
  // The second launch's page checks are not asked of the first.
  assert.deepEqual(smokeProblems({ ...passed, nativeEvidenceSheet: false }, false), []);
});

test("a scan that was never cancelled, a failed update check and a run that stopped early all fail", () => {
  assert.match(smokeProblems(undefined, false).join(), /did not finish/);
  assert.match(smokeProblems({ ...passed, finished: undefined }, false).join(), /did not finish/);
  assert.match(
    smokeProblems({ ...passed, nativeCancelScan: "finished-first" }, false).join(),
    /Cancel scan ended as finished-first/,
  );
  assert.match(
    smokeProblems({ ...passed, nativeUpdateAll: "check-failed" }, false).join(),
    /Update all ended as check-failed/,
  );
  assert.match(smokeProblems({ ...passed, connected: false }, false).join(), /connected/);
  assert.match(
    smokeProblems({ ...passed, nativeVersionDrift: false }, true).join(),
    /nativeVersionDrift/,
  );
  assert.equal(smokeProblems({ finished: true }, true).length, 8);
});
