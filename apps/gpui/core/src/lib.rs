//! Versionstead's desktop logic without a user interface: the coordinator's wire contracts and the
//! view-model rules ported from `apps/web/src`. `tests/golden_*.rs` hold each port to the TypeScript.

pub mod appearance;
pub mod attention;
pub mod computers;
pub mod diagnostics;
pub mod drift;
pub mod everything;
pub mod exports;
pub mod keys;
pub mod model;
pub mod palette;
pub mod polling;
pub mod projects;
pub mod release;
pub mod settings;
pub mod sources;
pub mod text;
pub mod timeline;
pub mod upgrade;
pub mod versions;
pub mod view;
pub mod web;
