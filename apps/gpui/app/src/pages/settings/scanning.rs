//! "Scanning": when scans run and what they may look up.

use gpui::{App, Context, IntoElement, ParentElement, Render, SharedString, Window, div};
use serde_json::json;

use super::{
    controls::{SettingGroup, SettingRow},
    save_preference, save_setting, unavailable,
};
use crate::{
    nav::Route,
    store::{action, store, store_entity},
    ui::{Select, Switch},
};

pub struct Section;
impl Section {
    pub fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self
    }
}

/// The usual choices, with the saved one when it is none of them.
fn choices<T: PartialOrd + Copy>(usual: &[T], current: T, label: impl Fn(T) -> String) -> Vec<(T, String)> {
    let mut values = usual.to_vec();
    if !values.contains(&current) {
        let index = values.iter().position(|value| *value > current).unwrap_or(values.len());
        values.insert(index, current);
    }
    values.into_iter().map(|value| (value, label(value))).collect()
}
fn interval(
    field: &'static str,
    label: &'static str,
    description: &'static str,
    minutes: f64,
    cx: &App,
) -> SettingRow {
    let options = choices(&[15., 60., 360., 720., 1440.], minutes, |value| match value {
        value if value < 60. => format!("{value} minutes"),
        60. => "1 hour".into(),
        value => format!("{} hours", value / 60.),
    });
    SettingRow::new(label, description).child(
        Select::new(field, label, minutes, options, move |value, _, cx| {
            save_setting(field, json!(value), cx)
        })
        .disabled(unavailable(&action::setting(field), cx)),
    )
}

impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let store = store(cx);
        let (Some(snapshot), Some(application)) = (&store.snapshot, &store.application) else {
            return div();
        };
        let settings = &snapshot.settings;
        let cooldown = settings.release_cooldown_days.unwrap_or(3);
        let days = choices(&[0, 1, 2, 3, 7, 14], cooldown, |days| match days {
            0 => "Off".into(),
            1 => "1 day".into(),
            days => format!("{days} days"),
        });
        let repositories = "automaticRepositoryScans";
        div()
            .child(
                SettingGroup::new("Schedule")
                    .child(
                        SettingRow::new(
                            "Scheduled scans",
                            "Keep checking selected projects and global tools when the window is closed.",
                        )
                        .child(
                            Switch::new("paused", "Scheduled scans", !settings.paused, |on, _, cx| {
                                save_setting("paused", json!(!on), cx);
                            })
                            .disabled(unavailable(&action::setting("paused"), cx)),
                        ),
                    )
                    .child(interval(
                        "pcIntervalMinutes",
                        "PC scan interval",
                        "Check installed global tools at this interval.",
                        settings.pc_interval_minutes,
                        cx,
                    ))
                    .child(interval(
                        "projectIntervalMinutes",
                        "Project scan interval",
                        "Check selected folders and connected repositories at this interval.",
                        settings.project_interval_minutes,
                        cx,
                    ))
                    .child(
                        SettingRow::new(
                            "Scan selected repositories automatically",
                            "Start a scan after selection, then follow the project schedule. Account access alone never selects a repository.",
                        )
                        .child(
                            Switch::new(
                                repositories,
                                "Scan selected repositories automatically",
                                application.preferences.automatic_repository_scans,
                                |on, _, cx| {
                                    save_preference(repositories, on, "Repository scan preference saved.", cx);
                                },
                            )
                            .disabled(unavailable(&action::preference(repositories), cx)),
                        ),
                    ),
            )
            .child(
                SettingGroup::new("Update safety")
                    .child(
                        SettingRow::new(
                            "Release cooldown",
                            "An update candidate released more recently than this is marked, and Update now asks before installing it. A release with no known date reads Release age unknown and is not held back. Off removes the age check.",
                        )
                        .child(
                            Select::new(
                                "cooldown",
                                "Release cooldown",
                                cooldown,
                                days.into_iter().map(|(days, label)| (days, SharedString::from(label))),
                                |days, _, cx| save_setting("releaseCooldownDays", json!(days), cx),
                            )
                            .disabled(unavailable(&action::setting("releaseCooldownDays"), cx)),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Use deps.dev for release age, license and provenance",
                            "Sends the package name and version of each public npm update candidate to deps.dev. Off leaves release age, license, and provenance unknown. A change applies from the next scan.",
                        )
                        .child(
                            Switch::new(
                                "deps-dev",
                                "Use deps.dev for release age, license and provenance",
                                settings.use_deps_dev.unwrap_or(true),
                                |on, _, cx| save_setting("useDepsDev", json!(on), cx),
                            )
                            .disabled(unavailable(&action::setting("useDepsDev"), cx)),
                        ),
                    ),
            )
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_saved_value_outside_the_usual_ones_is_offered_in_order() {
        let label = |value: i32| value.to_string();
        assert_eq!(
            super::choices(&[1, 5], 3, label).iter().map(|(value, _)| *value).collect::<Vec<_>>(),
            [1, 3, 5]
        );
        assert_eq!(super::choices(&[1, 5], 9, label).len(), 3);
        assert_eq!(super::choices(&[1, 5], 5, label).len(), 2);
    }
}
