//! The owner's saved project commands, run through the helper.

use gpui::App;
use serde_json::json;
use versionstead_core::model::{ActionRun, ProjectAction};

use super::helper;

type Done<T> = Result<T, String>;

/// Runs a saved command. It is refused when the coordinator now holds a different one.
pub fn run(
    project: &str,
    action: &ProjectAction,
    done: impl FnOnce(Done<ActionRun>, &mut App) + 'static,
    cx: &mut App,
) {
    let input = json!({ "projectId": project, "actionId": action.id, "expectedCommand": action.command });
    helper::call("action-run", input, done, cx);
}
/// How a run stands now. Poll it while it is running.
pub fn status(run: &str, done: impl FnOnce(Done<ActionRun>, &mut App) + 'static, cx: &mut App) {
    helper::call("action-status", json!(run), done, cx);
}
pub fn stop(run: &str, done: impl FnOnce(Done<ActionRun>, &mut App) + 'static, cx: &mut App) {
    helper::call("action-stop", json!(run), done, cx);
}
/// The latest run of this action since the helper started, if any.
pub fn latest(
    project: &str,
    action: &str,
    done: impl FnOnce(Done<Option<ActionRun>>, &mut App) + 'static,
    cx: &mut App,
) {
    helper::call("action-latest", json!({ "projectId": project, "actionId": action }), done, cx);
}
/// The program that runs the commands, such as "/bin/bash".
pub fn shell(done: impl FnOnce(Done<String>, &mut App) + 'static, cx: &mut App) {
    helper::call("action-shell", json!(null), done, cx);
}
/// Stops a project's command before the project is removed.
pub fn stop_project(project: &str, done: impl FnOnce(&mut App) + 'static, cx: &mut App) {
    helper::call("action-stop-project", json!(project), |_: Done<()>, cx| done(cx), cx);
}
