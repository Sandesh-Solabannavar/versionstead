// What the desktop smoke's last line must hold for a launch to pass. A check that failed inside the app
// threw there and never printed the line; these are the outcomes it measured and reported.

/** What is wrong with one launch's report: nothing when it passed. `capture` is the second launch, which
 * also reads the pages that need a scanned project. */
export function smokeProblems(result, capture) {
  if (result?.finished !== true) return ["the smoke did not finish"];
  const problems = [];
  for (const key of [
    "connected",
    "nativeFolderBridge",
    ...(capture
      ? [
          "nativeGroupedProjects",
          "nativeEvidenceSheet",
          "nativeUpgradeCommands",
          "nativeVersionDrift",
        ]
      : []),
  ])
    if (result[key] !== true) problems.push(`${key} is not true`);
  // A scan that finished before Cancel scan could be pressed proves nothing about the button.
  if (result.nativeCancelScan !== "cancelled")
    problems.push(`Cancel scan ended as ${result.nativeCancelScan}`);
  // "no-updates" is a check that ran and found none; a check that failed is not that.
  if (!["declined", "no-updates", "updated"].includes(result.nativeUpdateAll))
    problems.push(`Update all ended as ${result.nativeUpdateAll}`);
  return problems;
}
