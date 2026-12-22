//! Holds the settings, colour, shortcut, source, computer, timeline, export and palette rules to
//! what the TypeScript returns. `fixtures/golden-tools.mjs` writes the expected results.

use std::{collections::HashMap, sync::LazyLock};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use versionstead_core::{
    appearance, computers, everything, exports, keys,
    model::{
        ConnectedComputer, Installation, MonitoringProgress, MonitoringSnapshot, ProjectAction,
        RemoteUpdateStatus, ScanProgress,
    },
    palette, polling, settings, sources, timeline,
};

/// `Date.UTC(2026, 11, 22, 12)`, the generator's clock.
const NOW: i64 = 1_797_940_800_000;
static GOLDEN: LazyLock<Value> = LazyLock::new(|| {
    // Every test reads this before it formats a date, and the time zone is cached at its first use.
    // SAFETY: nothing here reads the environment except through std, which locks it.
    unsafe { std::env::set_var("TZ", "UTC") };
    serde_json::from_str(include_str!("golden_tools.json")).expect("golden JSON")
});
static SNAPSHOTS: LazyLock<HashMap<String, MonitoringSnapshot>> =
    LazyLock::new(|| arg(&json!([GOLDEN["snapshots"]]), 0));

fn arg<T: DeserializeOwned>(input: &Value, index: usize) -> T {
    let value = input.get(index).cloned().unwrap_or_default();
    serde_json::from_value(value.clone()).unwrap_or_else(|error| panic!("argument {index} {value}: {error}"))
}
fn json(value: impl Serialize) -> Value {
    serde_json::to_value(value).expect("serializable result")
}
fn snapshot(input: &Value, index: usize) -> Option<&'static MonitoringSnapshot> {
    input[index].as_str().map(|name| &SNAPSHOTS[name])
}
/// Runs every recorded input of `name`; an `Err` matches a recorded error message.
fn check<T: Serialize>(name: &str, run: impl Fn(&Value) -> Result<T, String>) {
    let cases = GOLDEN["cases"][name].as_array().unwrap_or_else(|| panic!("no golden cases for {name}"));
    for (index, case) in cases.iter().enumerate() {
        let actual = run(&case["input"]).map(json);
        // An absent output is JavaScript's undefined.
        let expected = match case.get("error") {
            Some(error) => Err(error.as_str().expect("a message").to_owned()),
            None => Ok(case["output"].clone()),
        };
        assert_eq!(actual, expected, "{name} #{index}, input {}", case["input"]);
    }
}

#[test]
fn appearance_preferences_and_themes() {
    use appearance::*;
    let themes = |custom: Value| [built_in_themes(), &read_custom_themes(&saved(custom))].concat();
    check("readTheme", |i| Ok(read_theme(&i[0])));
    check("readAppearance", |i| Ok(read_appearance(&i[0])));
    check("isThemeColor", |i| Ok(Color::parse(&arg::<String>(i, 0)).is_some()));
    check("parseTheme", |i| parse_theme(&i[0]));
    check("serializeTheme", |i| {
        let id = i[0]["id"].as_str().expect("theme id");
        let theme = themes(json!([i[0]])).into_iter().find(|theme| theme.id == id);
        Ok(serialize_theme(&theme.expect("known theme")))
    });
    check("importTooLarge", |i| {
        Ok(import_theme(&" ".repeat(arg(i, 0))).is_err_and(|error| error.contains("64 KiB")))
    });
    check("readCustomThemes", |i| Ok(read_custom_themes(&i[0])));
    check("readThemeHalves", |i| {
        Ok(read_theme_halves(&i[0], &themes(i.get(1).cloned().unwrap_or(json!([])))))
    });
    check("builtInThemes", |_| Ok(built_in_themes()));

    let theme = parse_theme(&GOLDEN["cases"]["parseTheme"][0]["input"][0]).expect("a valid theme");
    assert_eq!(import_theme(&serialize_theme(&theme)).as_ref(), Ok(&theme));
    assert_eq!(read_custom_themes(&saved_custom_themes(std::slice::from_ref(&theme))), [theme]);
}
/// Themes as the web interface stores them, from themes as TypeScript holds them.
fn saved(themes: Value) -> Value {
    let mut themes = themes;
    for theme in themes.as_array_mut().into_iter().flatten() {
        theme["version"] = json!(1);
    }
    themes
}

/// Chromium painted the expected colours, so rounding may differ by one step of 255.
#[test]
fn tokens_match_chromium() {
    use appearance::*;
    let bytes = |hex: &str| -> Vec<i32> {
        let digits = hex.trim_start_matches('#');
        (0..digits.len() / 2)
            .map(|i| i32::from_str_radix(&digits[i * 2..i * 2 + 2], 16).expect("hex"))
            .collect()
    };
    for case in GOLDEN["cases"]["tokens"].as_array().expect("colour cases") {
        let [id, mode, contrast] = [0, 1, 2].map(|index| &case["input"][index]);
        let theme = built_in_themes().iter().find(|theme| theme.id == *id).expect("built-in theme");
        let mode = Mode::parse(mode.as_str().expect("mode")).expect("mode");
        let contrast = contrast.as_u64().expect("contrast") as u32;
        let actual = json(tokens(theme.half(mode), contrast, mode));
        let expected = case["output"].as_object().expect("colours");
        assert_eq!(actual.as_object().expect("tokens").len(), expected.len());
        for (name, colour) in expected {
            let (actual, expected) = (actual[name].as_str().expect("a token"), colour.as_str().expect("hex"));
            let (a, b) = (bytes(actual), bytes(expected));
            assert!(
                a.len() == b.len() && a.iter().zip(&b).all(|(a, b)| (a - b).abs() <= 1),
                "{id} {mode:?} at {contrast}%: {name} is {actual}, Chromium paints {expected}"
            );
        }
    }
}

#[test]
fn shortcuts() {
    use keys::*;
    check("keyChord", |i| {
        let held = |name: &str| i[0][name].as_bool().expect("a modifier");
        let press = KeyPress {
            key: i[0]["key"].as_str().expect("a key"),
            code: i[0]["code"].as_str().expect("a code"),
            ctrl_key: held("ctrlKey"),
            meta_key: held("metaKey"),
            alt_key: held("altKey"),
            shift_key: held("shiftKey"),
        };
        Ok(key_chord(press, arg(i, 1)))
    });
    check("canonicalChord", |i| Ok(canonical_chord(&arg::<String>(i, 0))));
    check("formatShortcut", |i| Ok(format_shortcut(&arg::<String>(i, 0), arg(i, 1))));
    check("hasCommandModifier", |i| Ok(has_command_modifier(&arg::<String>(i, 0))));
    check("readBindings", |i| Ok(read_bindings(&i[0])));
    check("bindingConflict", |i| {
        Ok(binding_conflict(&read_bindings(&i[0]), arg(i, 1), &arg::<String>(i, 2)))
    });
    check("commands", |_| {
        let command = |c: &Command| json!({ "id": c, "label": c.label(), "binding": c.default_binding() });
        Ok(Command::ALL.iter().map(command).collect::<Vec<_>>())
    });
    check("isMac", |i| Ok(is_mac(&arg::<String>(i, 0))));
}

#[test]
fn settings_and_project_settings() {
    use settings::*;
    check("settingsSections", |_| Ok(SETTINGS_SECTIONS));
    check("settingTargetId", |i| Ok(setting_target_id(&arg::<String>(i, 0))));
    check("searchSettings", |i| Ok(search_settings(&arg::<String>(i, 0), arg(i, 1))));
    check("workspaceHref", |i| Ok(workspace_href(&arg::<String>(i, 0))));

    let bindings = keys::Bindings::default();
    check("validActionShortcut", |i| Ok(valid_action_shortcut(&arg::<String>(i, 0))));
    check("actionShortcutProblem", |i| {
        let (id, chord): (String, String) = (arg(i, 1), arg(i, 2));
        Ok(action_shortcut_problem(&arg::<Vec<_>>(i, 0), &id, &chord, &bindings, arg(i, 3)))
    });
    check("actionShortcutConflict", |i| {
        let (id, chord): (String, String) = (arg(i, 1), arg(i, 2));
        Ok(action_shortcut_conflict(&arg::<Vec<_>>(i, 0), &id, &chord, &bindings))
    });
    check("actionForChord", |i| {
        let actions: Vec<ProjectAction> = arg(i, 0);
        let chord: Option<String> = arg(i, 1);
        Ok(action_for_chord(&actions, chord.as_deref().unwrap_or(""), &bindings).map(|one| one.id.clone()))
    });
    check("commandNotes", |i| {
        let (platform, shell): (String, Option<String>) = (arg(i, 0), arg(i, 1));
        Ok([command_runner_note(&platform, shell.as_deref()), command_syntax_note(&platform).into()])
    });
    check("groupSettingsProjects", |i| {
        let members: Vec<(String, _)> = arg(i, 0);
        let member = |(environment, project): (String, _)| ProjectSettingsMember {
            label: environment.clone(),
            environment,
            project,
        };
        let groups = group_settings_projects(members.into_iter().map(member).collect());
        let ids = |group: &ProjectSettingsGroup| -> Vec<String> {
            group.members.iter().map(|m| format!("{}:{}", m.environment, m.project.id)).collect()
        };
        Ok(groups
            .iter()
            .map(|group| json!({ "key": group.key, "name": group.name, "members": ids(group) }))
            .collect::<Vec<_>>())
    });
    check("validateProjectChanges", |i| validate_project_changes(&arg(i, 0)));
}

#[test]
fn sources_and_addresses() {
    use sources::*;
    check("folderPlaceholder", |i| Ok(folder_placeholder(&arg::<String>(i, 0))));
    check("repositoryLocation", |i| Ok(repository_location(&arg::<String>(i, 0))));
    check("externalApplicationUrl", |i| Ok(external_application_url(&arg::<String>(i, 0))));
    check("externalAdvisoryUrl", |i| Ok(external_advisory_url(&arg::<String>(i, 0))));
    check("externalPackageUrl", |i| Ok(external_package_url(&arg::<String>(i, 0))));
    check("externalRepositoryUrl", |i| Ok(external_repository_url(&arg::<String>(i, 0))));
    check("safeExternalUrl", |i| Ok(safe_external_url(&arg::<String>(i, 0))));
    check("repositoryMatches", |i| Ok(repository_matches(&arg(i, 0), &arg::<String>(i, 1))));
    check("providerPresentation", |i| Ok(provider_presentation(&arg(i, 0), &arg(i, 1))));
    check("credentialStorageMessage", |i| Ok(credential_storage_message(&arg(i, 0)).map(str::to_owned)));
    check("credentialStorageLocation", |i| Ok(credential_storage_location(&arg::<String>(i, 0))));
}

#[test]
fn paired_computers() {
    use computers::*;
    check("computerStatus", |i| Ok(computer_status(&arg(i, 0))));
    check("latestEvidence", |i| {
        let (held, unreadable): (Option<String>, Option<String>) = (arg(i, 1), arg(i, 2));
        Ok(latest_evidence(&arg(i, 0), held.as_deref(), unreadable.as_deref()))
    });
    check("staleEvidence", |i| {
        let computers: Vec<ConnectedComputer> = arg(i, 0);
        let (held, unreadable): (Option<String>, Option<String>) = (arg(i, 1), arg(i, 2));
        let of_a = |id: &str, digest: &'_ Option<String>| digest.clone().filter(|_| id == "a");
        let stale = computers.iter().filter(|computer| {
            let (held, unreadable) = (of_a(&computer.id, &held), of_a(&computer.id, &unreadable));
            let one = std::slice::from_ref(*computer);
            !stale_evidence(one, |_| held.as_deref(), |_| unreadable.as_deref()).is_empty()
        });
        Ok(stale.map(|computer| computer.id.clone()).collect::<Vec<_>>())
    });
    check("remoteUpdateHold", |i| {
        let (status, own): (Option<_>, Option<String>) = (arg(i, 1), arg(i, 3));
        Ok(remote_update_hold(&arg(i, 0), status.as_ref(), snapshot(i, 2), own.as_deref()))
    });
    check("parsePairingInvitation", |i| parse_pairing_invitation(&arg::<String>(i, 0)));
    check("peerAddress", |i| {
        let address: String = arg(i, 0);
        Ok([private_peer_address(&address), is_tailscale_peer_address(&address)])
    });
    check("normalizePeerOrigin", |i| normalize_peer_origin(&arg::<String>(i, 0)));
    check("remotePairingFields", |i| remote_pairing_fields(&arg::<String>(i, 0), &arg::<String>(i, 1)));
    check("validUpdateRequest", |i| Ok(valid_update_request(&arg(i, 0))));
    check("validRemoteDelivery", |i| Ok(valid_remote_delivery(&arg(i, 0))));
}

#[test]
fn application_poll_keeps_an_etag_only_with_a_decoded_body() {
    let body = GOLDEN["cases"]["credentialStorageMessage"][0]["input"][0].to_string();
    let mut poll = computers::ApplicationPoll::default();
    assert!(poll.receive(Some("bad".into()), "{".into()).is_err());
    assert_eq!(poll.etag, None);
    assert!(poll.receive(Some("one".into()), body.clone()).expect("a snapshot").is_some());
    assert_eq!(poll.etag.as_deref(), Some("one"));
    // The same body under a new ETag changes nothing on the page.
    assert!(poll.receive(Some("two".into()), body).expect("a snapshot").is_none());
    assert_eq!(poll.etag.as_deref(), Some("two"));
    assert!(poll.receive(Some("three".into()), "{".into()).is_err());
    assert_eq!(poll.etag.as_deref(), Some("two"));
}

#[test]
fn scan_timelines() {
    check("scanTimeline", |i| {
        let automatic = arg(i, 1);
        Ok(timeline::scan_timeline(snapshot(i, 0).expect("a snapshot"), NOW, |_| automatic))
    });
}

#[test]
fn polls_and_pending_actions() {
    use polling::*;
    check("etagRevision", |i| Ok(etag_revision(arg::<Option<String>>(i, 0).as_deref())));
    check("snapshotRequest", |i| {
        let (etag, progress): (Option<String>, Option<MonitoringProgress>) = (arg(i, 0), arg(i, 1));
        Ok(match snapshot_request(etag.as_deref(), progress.as_ref(), arg(i, 2)) {
            SnapshotRead::Skip => json!(null),
            SnapshotRead::Full => json!({}),
            SnapshotRead::IfChanged(etag) => json!({ "If-None-Match": etag }),
        })
    });
    check("sameScanTargets", |i| {
        let (a, b): (Option<ScanProgress>, Option<ScanProgress>) = (arg(i, 0), arg(i, 1));
        Ok(same_scan_targets(a.as_ref(), b.as_ref()))
    });
    for case in GOLDEN["cases"]["withProgress"].as_array().expect("cases") {
        let mut shown = snapshot(&case["input"], 0).expect("a snapshot").clone();
        apply_progress(&mut shown, &arg(&case["input"], 1));
        // Decoded first: the model holds JavaScript's whole numbers as floats.
        let mut expected = case["output"].clone();
        expected["revision"] = json!("");
        let expected: MonitoringProgress = arg(&json!([expected]), 0);
        assert_eq!(shown.scan_progress, Some(expected.scan_progress));
        assert_eq!(shown.notification_summary, expected.notification_summary);
        assert_eq!(shown.notification_next_at, expected.notification_next_at);
    }
    check("notificationHistory", |i| {
        let mut history = NotificationHistory::new(&i[0]);
        let added: Vec<bool> = arg::<Vec<String>>(i, 1).iter().map(|id| history.remember(id)).collect();
        Ok(json!([added, history.read()]))
    });
    check("actionKeys", |i| {
        use action_keys::*;
        let id = &arg::<String>(i, 0);
        let fixed = [SESSION, ADD_PROJECT, CANCEL_SCAN, SHARING, INVITATION, UPDATE].map(String::from);
        let scans = [scan("pc", None), scan("projects", Some(id))];
        let named =
            [remove_project, project_mode, finding_rule, setting, preference, provider, client, environment];
        Ok([&fixed[..], &scans, &named.map(|key| key(id))].concat())
    });
    check("settled", |i| {
        let mut keys = arg(i, 0);
        settle(&mut keys, &arg::<String>(i, 1));
        Ok(keys)
    });
}

#[test]
fn command_palette() {
    use palette::*;
    let indexes: HashMap<&str, PaletteIndex> =
        SNAPSHOTS.iter().map(|(name, snapshot)| (name.as_str(), PaletteIndex::new(snapshot))).collect();
    let themes = appearance::built_in_themes();
    check("paletteItems", |i| {
        let workspace = snapshot(i, 0).map(|one| (one, &indexes[i[0].as_str().expect("a name")]));
        Ok(palette_items(workspace, &arg::<String>(i, 1), arg(i, 2), arg(i, 3), themes))
    });
    check("paletteKey", |i| {
        Ok(palette_key(&arg::<String>(i, 0), arg(i, 1), arg(i, 2), arg(i, 3), arg(i, 4)))
    });
    check("resultsNotice", |i| Ok(results_notice(arg(i, 0))));

    let small = &SNAPSHOTS["small"];
    let items = palette_items(Some((small, &indexes["small"])), "", true, true, themes);
    assert_eq!(active_index(&items, Some(&items[2].id)), 2);
    assert_eq!((active_index(&items, Some("gone")), active_index(&items, None)), (0, 0));
}

#[test]
fn findings_exports() {
    use exports::*;
    check("plainText", |i| Ok(plain_text(&arg::<String>(i, 0))));
    check("csvCell", |i| Ok(csv_cell(&arg::<String>(i, 0))));
    check("choiceScope", |i| Ok(scope_choice(&choice_scope(&arg::<String>(i, 0)))));
    check("exportFindings", |i| {
        let scope = choice_scope(&arg::<String>(i, 1));
        let file = export_findings(snapshot(i, 0).expect("a snapshot"), &scope, arg(i, 2), NOW);
        let copied = copyable_text(&file) == file.text;
        Ok(json!({ "file": file, "copied": copied }))
    });
}

#[test]
fn update_everything() {
    use everything::*;
    check("planPc", |i| {
        let (hold, status, latest): (_, Option<RemoteUpdateStatus>, Option<String>) =
            (arg(i, 0), arg(i, 2), arg(i, 3));
        Ok(plan_pc(Evidence {
            id: "studio",
            label: "Studio PC",
            local: false,
            hold,
            snapshot: snapshot(i, 1),
            status: status.as_ref(),
            latest_version: latest.as_deref(),
            now: NOW,
        }))
    });
    /// A PC with scripted answers, the last of which lasts; `sleep` moves the clock.
    #[derive(Default)]
    struct Pc {
        answers: Vec<Option<RemoteUpdateStatus>>,
        next: usize,
        refusals: [Option<String>; 2],
        clock: i64,
        stages: Vec<PcStage>,
        calls: Vec<&'static str>,
    }
    impl PcDeps for Pc {
        async fn read(&mut self) -> Result<RemoteUpdateStatus, String> {
            self.calls.push("read");
            self.next += 1;
            self.answers[(self.next - 1).min(self.answers.len() - 1)].clone().ok_or("unreachable".into())
        }
        async fn start_tools(&mut self, _: &[Installation]) -> Result<(), String> {
            self.calls.push("startTools");
            self.refusals[0].clone().map_or(Ok(()), Err)
        }
        async fn start_app(&mut self) -> Result<(), String> {
            self.calls.push("startApp");
            self.refusals[1].clone().map_or(Ok(()), Err)
        }
        async fn sleep(&mut self, ms: u64) {
            self.clock += ms as i64;
        }
        fn now(&self) -> i64 {
            self.clock
        }
        fn on_stage(&mut self, stage: PcStage) {
            self.stages.push(stage);
        }
    }
    check("updatePc", |i| {
        let mut pc = Pc { refusals: [arg(i, 2), arg(i, 3)], ..Pc::default() };
        for read in i[1].as_array().expect("answers") {
            let (times, answer) = if read.is_array() { (arg(read, 0), &read[1]) } else { (1, read) };
            pc.answers.extend(vec![arg(&json!([answer]), 0); times]);
        }
        let plan = arg(i, 0);
        // Nothing here waits, so one poll ends it.
        let result = {
            let run = std::pin::pin!(update_pc(&plan, &mut pc));
            run.poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
        };
        let std::task::Poll::Ready(PcResult { failure, updated }) = result else { panic!("the run waits") };
        pc.calls.truncate(8);
        Ok(
            json!({ "failure": failure, "updated": updated, "stages": pc.stages, "calls": pc.calls, "clock": pc.clock }),
        )
    });
}
