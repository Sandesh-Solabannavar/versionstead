//! What Settings › Diagnostics says about the coordinator's own files (`diagnostics.ts`).

use crate::{
    model::{DatabaseCheck, DatabaseStatus, Diagnostics, SnapshotRuntime},
    view::host_label,
};

/// Kilobytes round up, so a file that holds something never reads as 0 KB.
pub fn file_size(bytes: f64) -> String {
    if bytes <= 999_000.0 {
        format!("{} KB", (bytes / 1000.0).ceil())
    } else {
        format!("{:.1} MB", bytes / 1_000_000.0)
    }
}

/// What the database check found, and what to do when it did not pass.
pub fn database_text(database: &DatabaseCheck) -> String {
    match database.status {
        DatabaseStatus::Ok => {
            return format!("The database passed its check ({}).", file_size(database.size_bytes));
        }
        DatabaseStatus::Damaged => {
            "The database is damaged, so changes may not be saved. Quit Versionstead, then restore it from a backup or move it aside to start fresh."
        }
        DatabaseStatus::Unreadable => {
            "The database could not be opened, so it was not checked. Check its file permissions."
        }
        DatabaseStatus::Missing => {
            "The database file is missing, so what Versionstead records now may be lost when it quits."
        }
    }
    .into()
}

/// Plain text to share: versions, platform and results, without paths, project, package or PC names.
pub fn diagnostics_report(
    result: &Diagnostics,
    runtime: &SnapshotRuntime,
    version: &str,
    desktop: bool,
) -> String {
    let Diagnostics { checked_at, database, log_bytes } = result;
    let mut found = database.status.as_str().to_owned();
    if database.status == DatabaseStatus::Ok {
        found += &format!(
            ", schema {}, {}, {} reclaimable",
            database.schema_version,
            file_size(database.size_bytes),
            file_size(database.reclaimable_bytes)
        );
    }
    [
        "Versionstead diagnostics".into(),
        format!("Version: {version}"),
        format!("Platform: {}", runtime.platform),
        format!("Host: {}", host_label(runtime.host, &runtime.platform)),
        format!("Window: {}", if desktop { "desktop app" } else { "browser" }),
        format!("Running since: {}", runtime.started_at),
        format!("Checked: {checked_at}"),
        format!("Database: {found}"),
        format!("Log: {}", log_bytes.map_or_else(|| "not read".into(), file_size)),
    ]
    .join("\n")
}
