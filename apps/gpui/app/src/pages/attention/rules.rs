//! Snoozing or ignoring several findings at once, with one Undo for all of them.

use std::{collections::HashSet, time::Duration};

use gpui::{App, AsyncApp, Context, Window};
use serde_json::{Value, json};
use versionstead_core::{
    model::{FindingRule, RuleMode, RuleScope},
    text::{now_ms, plural},
};

use super::{
    super::shared::{ReasonAnswer, ask_reason},
    Attention, rule_targets,
};
use crate::{
    client::{Client, Reply, blocking},
    store::{store, store_entity},
    toast::{self, Toast},
};

const TIMEOUT: Duration = Duration::from_secs(15);

/// Where focus goes once a row has left.
pub struct Recover {
    pub row: Option<String>,
    /// Leaves focus alone when it is on another control.
    pub only: bool,
}
/// The row that takes the place of the first `removed` one, or the last row left.
pub fn neighbour(rows: &[String], removed: impl Fn(&str) -> bool) -> Option<String> {
    let index = rows.iter().position(|row| removed(row)).unwrap_or(0);
    let left: Vec<_> = rows.iter().filter(|row| !removed(row)).collect();
    left.get(index).or(left.last()).map(|row| (*row).clone())
}

#[derive(Default)]
struct Outcome {
    /// The rules to delete on Undo. Findings can share a scope, such as one package in two workspaces,
    /// and the coordinator then keeps only the last rule, so an earlier one is not here.
    rules: Vec<(RuleScope, String)>,
    done: HashSet<String>,
    failed: usize,
    error: Option<String>,
    unauthorized: bool,
}
/// Adds a rule for each finding, one after another. A refused token ends it: the rest would fail too.
fn add_rules(ids: &[String], add: impl Fn(&str) -> Reply<FindingRule>) -> Outcome {
    let mut outcome = Outcome::default();
    for (index, id) in ids.iter().enumerate() {
        match add(id) {
            Ok(rule) => {
                match outcome.rules.iter_mut().find(|(scope, _)| *scope == rule.scope) {
                    Some((_, kept)) => *kept = rule.id,
                    None => outcome.rules.push((rule.scope, rule.id)),
                }
                outcome.done.insert(id.clone());
            }
            Err(error) => {
                outcome.failed += 1;
                outcome.error.get_or_insert(error.message);
                if error.status == 401 {
                    outcome.unauthorized = true;
                    outcome.failed += ids.len() - index - 1;
                    break;
                }
            }
        }
    }
    outcome
}
/// Reads the coordinator again and waits for it.
async fn refreshed(cx: &mut AsyncApp) {
    cx.update(|cx| store_entity(cx).update(cx, |store, cx| store.refresh(cx)));
    while cx.update(|cx| store(cx).refreshing) {
        cx.background_executor().timer(Duration::from_millis(15)).await;
    }
}
fn no_client() -> crate::client::RequestError {
    crate::client::RequestError::new(0, "The coordinator could not be reached.")
}

impl Attention {
    pub(super) fn snooze(&mut self, ids: Vec<String>, days: u32, cx: &mut Context<Self>) {
        self.apply(ids, json!({ "mode": RuleMode::Snooze, "days": days }), None, cx);
    }
    /// Asks for the reason first. The findings are the ones chosen now, whatever arrives meanwhile.
    pub(super) fn ignore(&mut self, ids: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        let title = format!("Ignore {}?", plural(ids.len(), "finding"));
        let label = format!("Ignore {}", plural(ids.len(), "finding"));
        let description = "Selected findings leave Needs attention, counts, and notifications until you stop ignoring them. Find them under Snoozed & ignored.";
        let page = cx.weak_entity();
        ask_reason(title, description, label, "Ignoring…", window, cx, move |reason, answer, cx| {
            let rule = json!({ "mode": RuleMode::Ignore, "reason": reason });
            let _ = page.update(cx, |this, cx| this.apply(ids.clone(), rule, Some(answer), cx));
        });
    }
    fn apply(&mut self, ids: Vec<String>, rule: Value, answer: Option<ReasonAnswer>, cx: &mut Context<Self>) {
        if ids.is_empty() || self.busy {
            return;
        }
        self.busy = true;
        cx.notify();
        let rows = self.visible_rows(cx);
        let packages = self.shown.iter().flat_map(|data| data.queue.packages());
        let packages: std::collections::HashMap<_, _> =
            packages.map(|item| (item.key.clone(), rule_targets(item))).collect();
        let client = store(cx).client.clone();
        let work = blocking(move || {
            add_rules(&ids, |id| {
                let mut body = rule.clone();
                body["findingId"] = json!(id);
                client.as_ref().ok_or_else(no_client)?.request(
                    "POST",
                    "/api/findings/rules",
                    Some(&body),
                    TIMEOUT,
                )
            })
        });
        cx.spawn(async move |this, cx| {
            let outcome = work.await.unwrap_or_default();
            // A finding that failed stays selected, so the owner can see it and try again.
            let _ = this.update(cx, |this, _| this.picked.retain(|id| !outcome.done.contains(id)));
            if !outcome.done.is_empty() || outcome.unauthorized {
                refreshed(cx).await;
            }
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                if !outcome.done.is_empty() {
                    let gone = |row: &str| match packages.get(row) {
                        Some(ids) => ids.iter().all(|id| outcome.done.contains(id)),
                        None => outcome.done.contains(row),
                    };
                    this.recover(&rows, gone, false, cx);
                }
                cx.notify();
            });
            cx.update(|cx| report(outcome, answer, cx));
        })
        .detach();
    }
}

/// Says what happened, in the dialog that asked when nothing was hidden, or else in a toast with Undo.
fn report(outcome: Outcome, answer: Option<ReasonAnswer>, cx: &mut App) {
    let verb = if answer.is_some() { "ignored" } else { "snoozed" };
    let undone = if answer.is_some() { "Ignore" } else { "Snooze" };
    if outcome.done.is_empty() {
        let error = outcome.error.unwrap_or_else(|| format!("Selected findings could not be {verb}."));
        match answer {
            Some(answer) if outcome.unauthorized => answer.done(cx),
            Some(answer) => answer.fail(error, cx),
            None if outcome.unauthorized => {}
            None => toast::add(Toast::error(error).id("action-feedback"), cx),
        }
        return;
    }
    if let Some(answer) = answer {
        answer.done(cx);
    }
    let count = plural(outcome.done.len(), "finding");
    let toast = if outcome.failed == 0 {
        Toast::success(format!("{count} {verb}. Listed under Snoozed & ignored."))
    } else {
        let error = outcome.error.map(|error| format!(" {error}")).unwrap_or_default();
        Toast::warning(format!("{count} {verb}; {} failed.{error}", plural(outcome.failed, "finding")))
    };
    let rules: Vec<_> = outcome.rules.into_iter().map(|(_, id)| id).collect();
    let id = format!("bulk-finding-rule-{}", now_ms());
    let toast = toast.id(id.clone()).timeout(Duration::from_secs(6)).action("Undo", move |cx| {
        toast::close(&id, cx);
        undo(rules.clone(), format!("{undone} undone for {count}."), cx);
    });
    toast::add(toast, cx);
}
fn undo(rules: Vec<String>, done: String, cx: &mut App) {
    let (client, total) = (store(cx).client.clone(), rules.len());
    let remove = |client: &Client, rule: &str| {
        // Rule IDs are UUIDs the coordinator made, but the path is still built from checked characters.
        let rule: String = rule.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        client.request::<Value>("DELETE", &format!("/api/findings/rules/{rule}"), Some(&json!({})), TIMEOUT)
    };
    let work = blocking(move || {
        let removed = |rule: &&String| client.as_ref().is_some_and(|client| remove(client, rule).is_ok());
        rules.iter().filter(removed).count()
    });
    cx.spawn(async move |cx| {
        let removed = work.await.unwrap_or(0);
        refreshed(cx).await;
        let toast = if removed == total {
            Toast::success(done)
        } else {
            Toast::warning(format!(
                "Undid {}; {} could not be removed.",
                plural(removed, "rule"),
                plural(total - removed, "rule")
            ))
        };
        cx.update(|cx| toast::add(toast.id("action-feedback"), cx));
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::RequestError;

    fn ids(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).into()).collect()
    }
    fn rule(id: &str, package: &str) -> FindingRule {
        serde_json::from_value(json!({
            "id": id, "mode": "snooze", "createdAt": "2026-12-20T00:00:00Z",
            "scope": { "subjectId": "shop", "kind": "advisory", "packageName": package },
        }))
        .unwrap()
    }

    #[test]
    fn focus_moves_to_the_row_in_the_removed_ones_place() {
        let rows = ids(&["a", "b", "c"]);
        assert_eq!(neighbour(&rows, |row| row == "b").as_deref(), Some("c"));
        assert_eq!(neighbour(&rows, |row| row == "c").as_deref(), Some("b"));
        assert_eq!(neighbour(&rows, |row| row != "c").as_deref(), Some("c"));
        assert_eq!(neighbour(&rows, |_| true), None);
    }

    #[test]
    fn undo_keeps_one_rule_for_each_scope_and_failures_are_counted() {
        let outcome = add_rules(&ids(&["r1", "bad", "r2", "r3"]), |id| match id {
            "bad" => Err(RequestError::new(409, "At most 500 rules are kept.")),
            "r3" => Ok(rule(id, "zod")),
            _ => Ok(rule(id, "lodash")),
        });
        let kept: Vec<_> = outcome.rules.iter().map(|(_, id)| id.as_str()).collect();
        assert_eq!((kept, outcome.done.len(), outcome.failed), (vec!["r2", "r3"], 3, 1));
        assert_eq!(outcome.error.as_deref(), Some("At most 500 rules are kept."));
    }

    #[test]
    fn a_refused_token_ends_the_batch() {
        let asked = std::cell::Cell::new(0);
        let outcome = add_rules(&ids(&["a", "b", "c"]), |_| {
            asked.set(asked.get() + 1);
            Err(RequestError::new(401, "Unauthorized"))
        });
        assert_eq!((asked.get(), outcome.failed, outcome.unauthorized), (1, 3, true));
    }
}
