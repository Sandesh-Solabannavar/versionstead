//! What this device remembers about the interface: appearance, shortcuts and the sidebar. Kept in one
//! JSON file in the application's own folder, under the keys the web interface uses in localStorage.

use std::{fs, path::PathBuf};

use gpui::{App, Global};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use versionstead_core::{
    appearance::{self, Appearance, Theme, ThemeDefinition, ThemeHalves},
    keys::{self, Bindings},
};

pub const SIDEBAR_MIN: f32 = 180.;
pub const SIDEBAR_DEFAULT: f32 = 205.;
pub const SIDEBAR_MAX: f32 = 400.;

/// Where the window was, and whether it was maximized over that place.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WindowPlace {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub maximized: bool,
}

pub struct Prefs {
    file: PathBuf,
    pub window: Option<WindowPlace>,
    pub theme: Theme,
    pub compact: bool,
    pub reduced_motion: bool,
    pub bindings: Bindings,
    pub appearance: Appearance,
    pub custom_themes: Vec<ThemeDefinition>,
    pub halves: ThemeHalves,
    pub sidebar_collapsed: bool,
    pub sidebar_width: f32,
    /// The notification summaries already shown, oldest first.
    pub shown_summaries: Vec<String>,
}
impl Global for Prefs {}

impl Prefs {
    pub fn load(file: PathBuf) -> Self {
        let saved: Value =
            fs::read(&file).ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        let custom_themes = appearance::read_custom_themes(&saved["themes"]);
        let mut prefs = Self {
            file,
            window: serde_json::from_value(saved["window"].clone()).ok(),
            theme: appearance::read_theme(&saved["theme"]),
            compact: saved["compact"] == true,
            reduced_motion: saved["reducedMotion"] == true,
            bindings: keys::read_bindings(&saved["keybindings"]),
            appearance: appearance::read_appearance(&saved["appearance"]),
            custom_themes,
            halves: appearance::read_theme_halves(&Value::Null, &[]),
            sidebar_collapsed: saved["sidebar-collapsed"] == true,
            sidebar_width: saved["sidebar-width"]
                .as_f64()
                .map_or(SIDEBAR_DEFAULT, |width| clamp_sidebar(width as f32)),
            shown_summaries: serde_json::from_value(saved["in-app-notifications"].clone())
                .unwrap_or_default(),
        };
        prefs.halves = appearance::read_theme_halves(&saved["theme-halves"], &prefs.themes());
        prefs
    }

    pub fn themes(&self) -> Vec<ThemeDefinition> {
        [appearance::built_in_themes(), &self.custom_themes].concat()
    }

    /// Saves in place of the old file, so an interrupted write never loses the preferences. A folder
    /// that cannot be written still leaves them in force for this session.
    fn save(&self) {
        let mut value = Map::new();
        for (key, item) in [
            ("window", json!(self.window)),
            ("theme", json!(self.theme)),
            ("compact", json!(self.compact)),
            ("reducedMotion", json!(self.reduced_motion)),
            ("keybindings", json!(self.bindings)),
            ("appearance", json!(self.appearance)),
            ("themes", appearance::saved_custom_themes(&self.custom_themes)),
            ("theme-halves", json!(self.halves)),
            ("sidebar-collapsed", json!(self.sidebar_collapsed)),
            ("sidebar-width", json!(self.sidebar_width)),
            ("in-app-notifications", json!(self.shown_summaries)),
        ] {
            value.insert(key.into(), item);
        }
        let written = crate::desktop::write_private(&self.file, Value::Object(value).to_string().as_bytes());
        if written.is_err() {
            eprintln!("Versionstead: this device's interface preferences could not be saved.");
        }
    }
}

pub fn prefs(cx: &App) -> &Prefs {
    cx.global::<Prefs>()
}
/// Keeps the newest 200 summaries, so one shown before is not shown again after a restart.
pub fn remember_summary(id: String, cx: &mut App) {
    let prefs = cx.global_mut::<Prefs>();
    prefs.shown_summaries.push(id);
    let extra = prefs.shown_summaries.len().saturating_sub(200);
    prefs.shown_summaries.drain(..extra);
    prefs.save();
}
pub fn remember_window(place: WindowPlace, cx: &mut App) {
    let prefs = cx.global_mut::<Prefs>();
    if prefs.window != Some(place) {
        prefs.window = Some(place);
        prefs.save();
    }
}
pub fn clamp_sidebar(width: f32) -> f32 {
    width.clamp(SIDEBAR_MIN, SIDEBAR_MAX).round()
}

/// Changes the preferences, saves them and puts them in force.
pub fn update(cx: &mut App, change: impl FnOnce(&mut Prefs)) {
    let prefs = cx.global_mut::<Prefs>();
    change(prefs);
    prefs.halves = appearance::read_theme_halves(&json!(prefs.halves), &prefs.themes());
    prefs.save();
    crate::shell::apply_look(cx);
}
