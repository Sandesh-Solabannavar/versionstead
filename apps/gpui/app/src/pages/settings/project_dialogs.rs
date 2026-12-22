//! The Project settings' dialogs: the icon picker and the editor of a saved command.

use std::{
    fs,
    hash::{BuildHasher, Hasher},
    io::Cursor,
    path::Path,
};

use gpui::{
    App, AppContext, Context, Div, Entity, FocusHandle, Focusable, InteractiveElement, IntoElement,
    KeyDownEvent, ParentElement, PathPromptOptions, Render, Role, ScrollHandle, SharedString, Stateful,
    StatefulInteractiveElement, Styled, WeakEntity, Window, div, prelude::FluentBuilder, relative,
};
use gpui_component::input::{InputEvent, InputState, Textarea, TextareaState};
use image::{ImageDecoder, ImageFormat, ImageReader, imageops};
use versionstead_core::{
    keys::{command_modifiers, format_shortcut, platform_name},
    model::{ActionIcon, PROJECT_ICON_COLORS, PROJECT_ICON_NAMES, ProjectAction, ProjectIcon},
    settings::{
        ProjectChanges, action_shortcut_conflict, action_shortcut_problem, command_syntax_note,
        validate_project_changes,
    },
    view::project_identity,
};

use super::{
    controls::dialog_text,
    project::{Detail, MAC, one_line},
};
use crate::{
    layers::{self, LayerId},
    pages::shared::{error_text, field_label},
    prefs::prefs,
    shell::chord,
    theme::look,
    ui::{
        Button, DialogFrame, Field, Glyph, Look, LookExt, Select, SteadyHover, column, mix, project_badge,
        project_color, px, row, scroll_area,
    },
};

const EMOJI: [&str; 12] = ["💻", "🚀", "📦", "🛠️", "🌐", "🧪", "🎮", "📚", "🧠", "🌱", "❤️", "⭐"];

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Icons,
    Emoji,
    Monogram,
}
struct IconPicker {
    layer: LayerId,
    project: WeakEntity<Detail>,
    name: String,
    kind: Kind,
    color: String,
    icon: String,
    query: Entity<InputState>,
    emoji: Entity<InputState>,
    letters: Entity<InputState>,
    scroll: ScrollHandle,
    pending: bool,
    error: Option<SharedString>,
}
pub(super) fn choose_icon(detail: &Detail, window: &mut Window, cx: &mut Context<Detail>) -> LayerId {
    let (name, icon) = (detail.project().name.clone(), detail.project().icon.clone());
    let project = cx.weak_entity();
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let (letters, color) = project_identity(&name);
            // What each kind starts with, before the project's own icon replaces its part.
            let mut this = (Kind::Icons, color.to_owned(), "folder".to_owned(), "💻".to_owned(), letters);
            match icon {
                Some(ProjectIcon::Lucide { name, color }) => (this.1, this.2) = (color, name),
                Some(ProjectIcon::Monogram { text, color }) => {
                    (this.0, this.1, this.4) = (Kind::Monogram, color, text);
                }
                Some(ProjectIcon::Emoji { emoji }) => (this.0, this.3) = (Kind::Emoji, emoji),
                Some(ProjectIcon::Image { .. }) | None => {}
            }
            let (kind, color, icon, emoji, letters) = this;
            let mut field = |text: String, placeholder: &'static str, limit: usize| {
                let field = cx.new(|cx| {
                    InputState::new(window, cx)
                        .default_value(text)
                        .placeholder(placeholder)
                        .validate(move |text, _| text.encode_utf16().count() <= limit)
                });
                cx.observe(&field, |_, _, cx| cx.notify()).detach();
                field
            };
            let query = field(String::new(), "Search icons", usize::MAX);
            let emoji = field(emoji, "", 32);
            let letters = field(letters, "One to three characters", 8);
            let first = match kind {
                Kind::Icons => &query,
                Kind::Emoji => &emoji,
                Kind::Monogram => &letters,
            };
            first.update(cx, |field, cx| field.focus(window, cx));
            IconPicker {
                layer,
                project,
                name,
                kind,
                color,
                icon,
                query,
                emoji,
                letters,
                scroll: ScrollHandle::new(),
                pending: false,
                error: None,
            }
        })
    })
}
impl IconPicker {
    fn chosen(&self, cx: &App) -> ProjectIcon {
        let color = self.color.clone();
        match self.kind {
            Kind::Icons => ProjectIcon::Lucide { name: self.icon.clone(), color },
            Kind::Emoji => ProjectIcon::Emoji { emoji: self.emoji.read(cx).value().to_string() },
            Kind::Monogram => {
                ProjectIcon::Monogram { text: self.letters.read(cx).value().trim().to_uppercase(), color }
            }
        }
    }
    fn save(&mut self, cx: &mut Context<Self>) {
        let changes = ProjectChanges { icon: Some(Some(self.chosen(cx))), ..Default::default() };
        // A wrong choice is told here only; the page behind shows what the coordinator refused.
        if let Err(error) = validate_project_changes(&changes) {
            self.error = Some(error.into());
            return cx.notify();
        }
        self.pending = true;
        cx.notify();
        send(&self.project, self.layer, changes, cx, |this, error| {
            this.pending = false;
            this.error = Some(error.into());
        });
    }
    fn kinds(&self, look: &Look, cx: &mut Context<Self>) -> impl IntoElement {
        let kinds = [(Kind::Icons, "Icons"), (Kind::Emoji, "Emoji"), (Kind::Monogram, "Monogram")];
        div().id("kinds").role(Role::Group).aria_label("Icon type").flex().gap(px(8.)).mb(px(18.)).children(
            kinds.map(|(kind, label)| {
                let on = self.kind == kind;
                toggle(look, label, on)
                    .h(px(32.))
                    .px(px(12.))
                    .flex()
                    .items_center()
                    .font_size(look, 13.)
                    .medium()
                    .shadow_xs()
                    .css_blur()
                    .when(on, |this| this.text_color(look.link).steady_hover())
                    .when(!on, |this| {
                        let quiet = if look.dark { look.input.opacity(0.32) } else { look.popover };
                        this.border_color(look.input)
                            .bg(quiet)
                            .hover(|style| style.bg(look.accent.opacity(0.5)))
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        (this.kind, this.error) = (kind, None);
                        cx.notify();
                    }))
                    .child(label)
            }),
        )
    }
    fn colors(&self, look: &Look, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("colors")
            .role(Role::Group)
            .aria_label("Icon color")
            .flex()
            .flex_wrap()
            .gap(px(8.))
            .mb(px(16.))
            .children(PROJECT_ICON_COLORS.map(|color| {
                let on = self.color == color;
                div()
                    .id(color)
                    .role(Role::Button)
                    .aria_label(color)
                    .aria_toggled(on.into())
                    .relative()
                    .size(px(22.))
                    .rounded_full()
                    .bg(project_color(color).unwrap_or(look.foreground))
                    .cursor_pointer()
                    .tab_index(0)
                    .focus_visible(|style| style.ring(look))
                    .when(on, |this| {
                        this.child(
                            div()
                                .absolute()
                                .inset(px(-5.))
                                .rounded_full()
                                .border_2()
                                .border_color(look.foreground),
                        )
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.color = color.into();
                        cx.notify();
                    }))
            }))
    }
    fn icons(&self, look: &Look, cx: &mut Context<Self>) -> impl IntoElement {
        let wanted = self.query.read(cx).value().to_lowercase();
        let icons = PROJECT_ICON_NAMES.into_iter().filter(|name| name.contains(&*wanted)).map(|name| {
            toggle(look, name, self.icon == name)
                .p(px(10.))
                .flex()
                .flex_col()
                .items_center()
                .gap(px(5.))
                .small(look)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.icon = name.into();
                    cx.notify();
                }))
                .child(Glyph::new(name).size(19.).color(look.foreground))
                .child(name.replace('-', " "))
        });
        div().child(Field::new(&self.query, "Search project icons")).child(
            div().my(px(14.)).child(
                scroll_area("icons", &self.scroll)
                    .max_h(px(260.))
                    .child(div().grid().grid_cols(4).gap(px(8.)).children(icons)),
            ),
        )
    }
    fn emoji(&self, look: &Look, cx: &mut Context<Self>) -> impl IntoElement {
        let chosen = self.emoji.read(cx).value();
        div()
            .child(div().grid().grid_cols(6).gap(px(8.)).mb(px(16.)).children(EMOJI.map(|emoji| {
                toggle(look, emoji, chosen == emoji)
                    .p(px(10.))
                    .flex()
                    .justify_center()
                    .font_size(look, 24.)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.emoji.update(cx, |field, cx| field.set_value(emoji, window, cx));
                    }))
                    .child(emoji)
            })))
            .child(Field::new(&self.emoji, "Custom emoji"))
    }
}
impl Render for IconPicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let body = div()
            .font_size(&look, 13.)
            .child(self.kinds(&look, cx))
            .when(self.kind != Kind::Emoji, |this| this.child(self.colors(&look, cx)))
            .child(match self.kind {
                Kind::Icons => self.icons(&look, cx).into_any_element(),
                Kind::Emoji => self.emoji(&look, cx).into_any_element(),
                Kind::Monogram => Field::new(&self.letters, "Monogram").into_any_element(),
            })
            .child(
                row()
                    .gap(px(8.))
                    .child(project_badge(&look, &self.name, Some(&self.chosen(cx)), 36.))
                    .child(div().min_w_0().child(self.name.clone())),
            )
            .children(self.error.clone().map(|error| dialog_text(&look, error_text(&look, one_line(&error)))))
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(self.pending)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("save")
                            .primary()
                            .label(if self.pending { "Saving…" } else { "Use icon" })
                            .disabled(self.pending)
                            .on_press(cx.listener(|this, _, _, cx| this.save(cx))),
                    ),
            );
        DialogFrame::new(layer, "Choose project icon", body)
            .description("Choose an icon, emoji, or monogram.")
    }
}
/// A choice in the picker; the chosen one is tinted.
fn toggle(look: &Look, name: &'static str, on: bool) -> Stateful<Div> {
    div()
        .id(name)
        .role(Role::Button)
        .aria_label(name)
        .aria_toggled(on.into())
        .rounded(px(8.))
        .border_1()
        .border_color(if on { look.primary } else { look.border })
        .bg(if on { mix(look.primary, 0.08, look.card) } else { look.card })
        .cursor_pointer()
        .tab_index(0)
        .focus_visible(|style| style.ring(look))
}
/// Saves a dialog's change through the page, and closes the dialog; or tells it why that failed.
fn send<V: 'static>(
    project: &WeakEntity<Detail>,
    layer: LayerId,
    changes: ProjectChanges,
    cx: &mut Context<V>,
    failed: impl FnOnce(&mut V, String) + 'static,
) {
    let dialog = cx.weak_entity();
    layers::set_dismissible(layer, false, cx);
    let done = move |error: Option<String>, cx: &mut App| {
        // The answer can come at once, while the dialog is still being updated.
        cx.defer(move |cx| {
            let Some(error) = error else { return layers::close(layer, cx) };
            layers::set_dismissible(layer, true, cx);
            let _ = dialog.update(cx, |this, cx| {
                failed(this, error);
                cx.notify();
            });
        });
    };
    if project.update(cx, |project, cx| project.change(changes, done, cx)).is_err() {
        layers::close(layer, cx);
    }
}

/// Asks for an image file and saves it as the project's icon.
pub(super) fn choose_icon_file(cx: &mut Context<Detail>) {
    let chosen = cx.prompt_for_paths(PathPromptOptions {
        files: true,
        directories: false,
        multiple: false,
        prompt: None,
    });
    cx.spawn(async move |this, cx| {
        let path = match chosen.await {
            Ok(Ok(Some(paths))) => paths.into_iter().next(),
            Ok(Ok(None)) | Err(_) => return,
            Ok(Err(_)) => {
                let _ = this.update(cx, |this, cx| this.refuse("The file picker could not be opened.", cx));
                return;
            }
        };
        let Some(path) = path else { return };
        let icon = cx.background_executor().spawn(async move { read_icon(&path) }).await;
        let _ = this.update(cx, |this, cx| match icon {
            Ok(icon) => {
                this.change(ProjectChanges { icon: Some(Some(icon)), ..Default::default() }, |_, _| {}, cx);
            }
            Err(error) => this.refuse(error, cx),
        });
    })
    .detach();
}
/// An image file as a project's icon: drawn to fit a transparent square of 48 pixels.
fn read_icon(path: &Path) -> Result<ProjectIcon, &'static str> {
    const UNREADABLE: &str = "The icon file could not be read.";
    const KINDS: &str = "Choose a PNG, JPEG, or WebP image up to 2 MiB.";
    // Checked before it is read: any file can be chosen here.
    let file = fs::metadata(path).map_err(|_| UNREADABLE)?;
    if !file.is_file() || file.len() > 2 * 1024 * 1024 {
        return Err(KINDS);
    }
    icon(&fs::read(path).map_err(|_| UNREADABLE)?, KINDS)
}
fn icon(bytes: &[u8], kinds: &'static str) -> Result<ProjectIcon, &'static str> {
    const BROKEN: &str = "The source image could not be decoded.";
    let format = image::guess_format(bytes).map_err(|_| kinds)?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP) {
        return Err(kinds);
    }
    let mut decoder =
        ImageReader::with_format(Cursor::new(bytes), format).into_decoder().map_err(|_| BROKEN)?;
    let (width, height) = decoder.dimensions();
    if width > 4096 || height > 4096 {
        return Err("Choose an image no larger than 4096 × 4096.");
    }
    // A photo says which way up it is.
    let turn = decoder.orientation().map_err(|_| BROKEN)?;
    let mut picture = image::DynamicImage::from_decoder(decoder).map_err(|_| BROKEN)?;
    picture.apply_orientation(turn);
    let scale = 48. / picture.width().max(picture.height()) as f32;
    let side = |length: u32| ((length as f32 * scale).round() as u32).clamp(1, 48);
    let (width, height) = (side(picture.width()), side(picture.height()));
    let small = imageops::resize(&picture.to_rgba8(), width, height, imageops::FilterType::Triangle);
    let mut square = image::RgbaImage::new(48, 48);
    imageops::replace(&mut square, &small, (48 - width as i64) / 2, (48 - height as i64) / 2);
    let mut png = Cursor::new(Vec::new());
    square.write_to(&mut png, ImageFormat::Png).map_err(|_| BROKEN)?;
    // 48 by 48 pixels stay under the 20,000 characters an icon may have, however little they compress.
    Ok(ProjectIcon::Image { data: format!("data:image/png;base64,{}", base64(png.get_ref())) })
}
fn base64(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let group = |chunk: &[u8]| {
        let bits = (0..3).fold(0, |bits, at| bits << 8 | u32::from(*chunk.get(at).unwrap_or(&0)));
        std::array::from_fn::<_, 4, _>(|at| match at <= chunk.len() {
            true => DIGITS[(bits >> (18 - 6 * at) & 63) as usize] as char,
            false => '=',
        })
    };
    bytes.chunks(3).flat_map(group).collect()
}

/// The icon in the file set for a saved command's own icon.
pub(super) fn action_glyph(icon: ActionIcon) -> &'static str {
    match icon {
        ActionIcon::Play => "play",
        ActionIcon::Terminal => "terminal",
        ActionIcon::Test => "flask-conical",
        ActionIcon::Build => "hammer",
        ActionIcon::Server => "server",
        ActionIcon::Package => "package",
    }
}

/// The longest command the coordinator keeps, in UTF-16 units.
const MAX_COMMAND: usize = 4096;
struct ActionEditor {
    layer: LayerId,
    project: WeakEntity<Detail>,
    /// Whether the command is a new one.
    new: bool,
    id: String,
    name: Entity<InputState>,
    icon: ActionIcon,
    shortcut: String,
    keys: FocusHandle,
    command: Entity<TextareaState>,
    pending: bool,
    deleting: bool,
    error: Option<SharedString>,
}
/// Edits a saved command, or a new one. Nothing here runs it.
pub(super) fn edit_action(
    action: Option<ProjectAction>,
    window: &mut Window,
    cx: &mut Context<Detail>,
) -> LayerId {
    let project = cx.weak_entity();
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let new = action.is_none();
            let action = action.unwrap_or_else(|| {
                // The standard library's hasher keys are its source of random numbers.
                let random = || std::hash::RandomState::new().build_hasher().finish();
                ProjectAction {
                    id: format!("{:016x}{:016x}", random(), random()),
                    name: String::new(),
                    command: String::new(),
                    icon: ActionIcon::Play,
                    shortcut: None,
                }
            });
            let name = cx.new(|cx| {
                InputState::new(window, cx)
                    .default_value(action.name)
                    .placeholder("Test")
                    .validate(|text, _| text.encode_utf16().count() <= 80)
            });
            name.update(cx, |name, cx| name.focus(window, cx));
            cx.subscribe(&name, |this: &mut ActionEditor, _, event, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) && !this.pending && !this.deleting {
                    this.save(false, cx);
                }
            })
            .detach();
            let command = cx.new(|cx| {
                TextareaState::new(window, cx).rows(4).default_value(action.command).placeholder("pnpm test")
            });
            cx.observe_in(&command, window, |_, command, window, cx| {
                let text = command.read(cx).value();
                let mut length = 0;
                let end = text.char_indices().find(|(_, char)| {
                    length += char.len_utf16();
                    length > MAX_COMMAND
                });
                if let Some((end, _)) = end {
                    let kept = text[..end].to_owned();
                    command.update(cx, |field, cx| field.set_value(kept, window, cx));
                }
                cx.notify();
            })
            .detach();
            ActionEditor {
                layer,
                project,
                new,
                id: action.id,
                name,
                icon: action.icon,
                shortcut: action.shortcut.unwrap_or_default(),
                keys: cx.focus_handle().tab_stop(true),
                command,
                pending: false,
                deleting: false,
                error: None,
            }
        })
    })
}
impl ActionEditor {
    fn saved(&self, cx: &App) -> Vec<ProjectAction> {
        self.project.read_with(cx, |project, _| project.actions().to_vec()).unwrap_or_default()
    }
    fn key(&mut self, event: &KeyDownEvent, cx: &mut Context<Self>) {
        // Tab and Escape keep their usual job, so the field never traps keyboard focus.
        if self.pending || matches!(event.keystroke.key.as_str(), "tab" | "escape") {
            return;
        }
        cx.stop_propagation();
        if matches!(event.keystroke.key.as_str(), "backspace" | "delete") {
            (self.shortcut, self.error) = (String::new(), None);
        } else if let Some(chord) = chord(&event.keystroke) {
            let bindings = &prefs(cx).bindings;
            let problem = action_shortcut_problem(&self.saved(cx), &self.id, &chord, bindings, MAC);
            if problem.is_none() {
                self.shortcut = chord;
            }
            self.error = problem.map(Into::into);
        }
        cx.notify();
    }
    fn save(&mut self, remove: bool, cx: &mut Context<Self>) {
        self.error = None;
        cx.notify();
        let mut actions = self.saved(cx);
        let place = actions.iter().position(|action| action.id == self.id);
        if remove {
            actions.retain(|action| action.id != self.id);
        } else {
            if let Some(error) =
                action_shortcut_conflict(&actions, &self.id, &self.shortcut, &prefs(cx).bindings)
            {
                return self.error = Some(error.into());
            }
            let edited = ProjectAction {
                id: self.id.clone(),
                name: self.name.read(cx).value().trim().to_owned(),
                command: self.command.read(cx).value().trim().to_owned(),
                icon: self.icon,
                shortcut: Some(self.shortcut.clone()).filter(|chord| !chord.is_empty()),
            };
            match place {
                Some(place) => actions[place] = edited,
                // One removed elsewhere meanwhile is not added again; saving the rest changes nothing.
                None if self.new => actions.push(edited),
                None => {}
            }
        }
        let changes = ProjectChanges { actions: Some(actions), ..Default::default() };
        if let Err(error) = validate_project_changes(&changes) {
            return self.error = Some(error.into());
        }
        self.pending = true;
        send(&self.project, self.layer, changes, cx, |this, error| {
            this.pending = false;
            this.error = Some(format!("{error} Your edits are still here.").into());
        });
    }
    fn shortcut_field(&self, look: &Look, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let shown = format_shortcut(&self.shortcut, MAC);
        let empty = shown.is_empty();
        row()
            .id("shortcut")
            .role(Role::TextInput)
            .aria_label("Action keybinding")
            .aria_value(shown.clone())
            .when(!self.pending, |this| {
                this.track_focus(&self.keys)
                    .on_key_down(cx.listener(|this, event, _, cx| this.key(event, cx)))
            })
            .h(px(32.))
            .px(px(9.))
            .rounded(px(8.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.card)
            .text_color(if empty { look.muted_foreground } else { look.foreground })
            .font_size(look, 11.)
            .when(self.keys.is_focused(window), |this| this.ring(look))
            .when(self.pending, |this| this.opacity(0.6))
            .child(if empty { "Press shortcut".into() } else { shown })
    }
    fn command_field(&self, look: &Look, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .h(px(100.))
            .overflow_hidden()
            .rounded(px(8.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.card)
            .when(self.command.focus_handle(cx).is_focused(window), |this| this.ring(look))
            .when(self.pending, |this| this.opacity(0.6))
            .child(
                Textarea::new(&self.command)
                    .appearance(false)
                    .bordered(false)
                    .disabled(self.pending)
                    .aria_label("Command")
                    .text_color(look.muted_foreground)
                    .font_family(look.mono)
                    .text_size(px(13. * look.mono_scale))
                    .line_height(relative(1.5))
                    // Inside the border. The text area sets its own text in by 10px.
                    .h(px(98.)),
            )
    }
}
impl Render for ActionEditor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (layer, pending) = (self.layer, self.pending);
        let editor = cx.entity();
        let icons = ActionIcon::ALL.iter().map(|icon| (*icon, icon.as_str()));
        let icon = Select::new("icon", "Action icon", self.icon, icons, move |icon, _, cx| {
            editor.update(cx, |this, cx| {
                this.icon = *icon;
                cx.notify();
            });
        })
        .w_full()
        .disabled(pending);
        let note = |text: String| div().small(&look).muted_text(&look).child(text);
        // `.field-label` has 14px under it, beside the form's own gap.
        let label = |label, control| field_label(&look, label, control).mb(px(14.));
        let body = column()
            .gap(px(12.))
            .font_size(&look, 13.)
            .child(label("Name", Field::new(&self.name, "Name").disabled(pending).into_any_element()))
            .child(icon)
            .child(label("Keybinding", self.shortcut_field(&look, window, cx).into_any_element()))
            .child(note(format!(
                "Shortcuts open the command panel for this project. Press {} with a key. Backspace clears a shortcut; Tab and Escape leave the field.",
                command_modifiers(MAC)
            )))
            .child(label("Command", self.command_field(&look, window, cx).into_any_element()))
            .child(note(command_syntax_note(platform_name()).into()))
            .children(self.error.clone().map(|error| error_text(&look, one_line(&error))))
            .when(self.deleting, |this| {
                let text = "Delete this saved action? This cannot be undone.";
                this.child(div().id("deleting").role(Role::Alert).child(text))
            })
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .when(!self.new, |this| {
                        let label = if self.deleting { "Confirm delete action" } else { "Delete" };
                        this.child(Button::new("delete").danger().label(label).disabled(pending).on_press(
                            cx.listener(|this, _, _, cx| {
                                if this.deleting {
                                    this.save(true, cx);
                                }
                                this.deleting = true;
                                cx.notify();
                            }),
                        ))
                    })
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(pending)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("save")
                            .primary()
                            .label(match (pending, self.new) {
                                (true, _) => "Saving…",
                                (_, true) => "Save action",
                                _ => "Save changes",
                            })
                            .disabled(pending || self.deleting)
                            .on_press(cx.listener(|this, _, _, cx| this.save(false, cx))),
                    ),
            );
        DialogFrame::new(layer, if self.new { "Add Action" } else { "Edit Action" }, body)
            .description("Project commands you launch manually, with optional shortcuts.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        // Opaque noise, so that it compresses badly.
        let pixel = |x: u32, y: u32| {
            let noise = x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(1_013_904_223);
            image::Rgba((noise | 0xff00_0000).to_le_bytes())
        };
        let mut bytes = Cursor::new(Vec::new());
        image::RgbaImage::from_fn(width, height, pixel).write_to(&mut bytes, ImageFormat::Png).unwrap();
        bytes.into_inner()
    }
    #[test]
    fn an_image_becomes_an_icon_the_coordinator_takes() {
        for (width, height) in [(48, 48), (300, 100), (1, 4096)] {
            let icon = icon(&png(width, height), "kind").unwrap();
            let ProjectIcon::Image { data } = &icon else { panic!("not an image") };
            let bytes = versionstead_core::web::atob(data.split_once(',').unwrap().1).unwrap();
            let small = image::load_from_memory(&bytes).unwrap().to_rgba8();
            assert_eq!((small.width(), small.height()), (48, 48));
            // A wide or tall picture is centred, with nothing beside it.
            assert_eq!(small.get_pixel(0, 0).0[3] == 0, width != height);
            let changes = ProjectChanges { icon: Some(Some(icon)), ..Default::default() };
            assert_eq!(validate_project_changes(&changes), Ok(()));
        }
    }
    #[test]
    fn other_files_are_refused() {
        assert_eq!(icon(b"GIF89a, not one of them", "kind"), Err("kind"));
        assert_eq!(icon(b"<svg/>", "kind"), Err("kind"));
        assert!(icon(&png(4097, 1), "kind").unwrap_err().contains("4096"));
        assert_eq!(icon(&png(9, 9)[..60], "kind"), Err("The source image could not be decoded."));
    }
}
