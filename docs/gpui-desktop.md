# GPUI desktop

`apps/gpui` is a second desktop application, written in Rust with [GPUI](https://gpui.rs). It has the same pages, wording and behavior as the Electron application of 0.4.21, apart from the differences below, and talks to the same coordinator. It runs from source on Linux; the released packages still contain the Electron application.

```sh
pnpm desktop:gpui
```

This builds the workspace, then builds and starts the release binary. It needs the Rust toolchain (edition 2024) and the libraries GPUI links on Linux: Wayland or X11, xkbcommon, Fontconfig and FreeType, and a Vulkan driver. Both applications can run at the same time on one coordinator.

## What it replaces, and what it does not

| Part                                        | Electron application                | GPUI application                                                                                                                                                       |
| ------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Window and pages                            | `apps/web` in Chromium              | `apps/gpui/app/src/{shell,pages,ui}`                                                                                                                                   |
| Presentation logic                          | `apps/web/src/*.ts`                 | `apps/gpui/core`, checked against the TypeScript output                                                                                                                |
| Tray, notifications, windows, single start  | `apps/desktop/src/main.ts`          | `apps/gpui/app/src/desktop`, `main.rs`                                                                                                                                 |
| Coordinator (scans, SQLite, pairing)        | `apps/server`, its own Node process | The same process, unchanged                                                                                                                                            |
| Starting the coordinator, updates, commands | `apps/desktop/src/*.ts` in Electron | The same TypeScript, in `apps/desktop/src/helper.ts`: a Node process that starts for the first such request, reads JSON lines on stdin, and ends after 20 idle seconds |

The helper keeps one implementation of the parts that install packages, run the owner's commands, or open a project's folder or a terminal in it. An idle GPUI window has no Node process of its own.

## Boundaries

- The coordinator stays on loopback. The application reads the private runtime file, sends the bearer capability over a loopback socket, and never writes it to a log.
- Update now, Update all and project commands go to the helper, which checks each request against the coordinator's current evidence before it runs anything, as the Electron main process does.
- `core/src/model.rs` decodes every reply. A malformed one is an error to the owner, never an empty list.
- Preferences are in `preferences.json` in `$XDG_CONFIG_HOME/versionstead-gpui` (owner-readable only), or in `VERSIONSTEAD_USER_DATA`. A lock and a socket in that folder keep one application per folder. Preferences of the Electron application are not imported.

## Differences from the Electron application

- Linux only. Windows and macOS are not implemented: the tray, the single-instance socket and the data folder are Linux code.
- It is not packaged, so it cannot update itself. The update drawer shows the manual steps, as a checkout of the Electron application does. Update everything runs this PC's tools and everything on the paired PCs, but leaves Versionstead on this PC to the owner, and a paired PC that asks this application to update itself is told to do it here.
- When a run of Update everything ends while the window is closed, the next update drawer shows its results. Electron opens the drawer in its hidden window.
- Closing the window frees it, so one opened again from the tray starts on the last page without its search and filters. Electron hides its window and keeps them.
- Every page opens at its top. Electron keeps the scroll position of the page before it.
- Page text cannot be selected; the copy actions and text fields work as before. Dialogs and drawers have the solid colour that the web interface's blur averages to, as GPUI cannot blur what is behind them.
- A lone Alt opens one list of the View and Window commands (with Edit in a text field) instead of three menus.
- Spelling is not checked in text fields, and they cannot be resized.
- Colors, dates, times and files are chosen in the application's own color picker and calendar, a half-hour list, and the desktop's file dialog without a filter by type or a title of its own.
- The open source notices are those of Versionstead's adapted code and icons; they do not list the Rust libraries yet.
- Positions can differ by a few pixels: GPUI rounds row heights differently, and the column widths of tables are set by hand.

## Benchmark

Measured on 2026-12-22, before the changes of 0.4.14 to 0.4.21 were ported, with `apps/gpui/scripts/benchmark.mjs`, on an Intel Core i5-6500T with integrated graphics, in a headless 1280×860 Wayland session, from source, against the same synthetic coordinator. Start-up times are medians of 14 launches; the rest are the means of two passes. Memory is the proportional set size of all the application's processes.

| Measure                                    | Electron   | GPUI       |
| ------------------------------------------ | ---------- | ---------- |
| Window appears                             | 785 ms     | 246 ms     |
| First page complete                        | 1,043 ms   | 309 ms     |
| First page complete, 300 projects          | 2,261 ms   | 758 ms     |
| Memory after start                         | 306 MB     | 61 MB      |
| Memory after start, 300 projects           | 547 MB     | 96 MB      |
| Memory in the tray                         | 323 MB     | 65 MB      |
| Graphics buffers, window open              | 65–75 MB   | 70 MB      |
| Processor time per page switch             | 54 ms      | 9 ms       |
| Processor use, window idle / during a scan | 0.5 / 1.4% | 0.1 / 0.4% |
| Processes                                  | 8          | 1          |

The coordinator is the same process for both and is not in these numbers: about 55 MB with two small projects.

## Checks

```sh
cd apps/gpui
cargo test && cargo clippy --all-targets
node fixtures/mock-coordinator.mjs /absolute/empty/folder
```

`core/tests/golden_*.json` hold what the TypeScript functions return for `fixtures/fixture.mjs`; after a change to one of those functions, run `node fixtures/golden-view.mjs` and `node fixtures/golden-tools.mjs` to write them again, and make the Rust code agree. The mock coordinator serves the same fixture to either application (`VERSIONSTEAD_DATA_DIR` names its folder), plays the updates of the paired PCs, and records each request that changes something in `requests.log`.

`scripts/assets.mjs` copies the icons that the pages use. `scripts/benchmark.mjs` compares both applications.
