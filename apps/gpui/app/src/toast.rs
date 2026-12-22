//! Short messages at the bottom right, newest in front. A toast with the ID of one on screen replaces it.

use std::{rc::Rc, time::Duration};

use gpui::{
    App, AppContext, Context, Entity, Global, InteractiveElement, IntoElement, ParentElement, Render, Role,
    SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use versionstead_core::text::Tone;

use crate::{
    theme::{look, px},
    ui::{Button, Glyph, LookExt, Size, Variant},
};

/// How many stay on screen, as in the web interface.
const LIMIT: usize = 3;

type Run = Rc<dyn Fn(&mut App)>;
pub struct Toast {
    id: SharedString,
    tone: Tone,
    title: SharedString,
    description: Option<SharedString>,
    timeout: Duration,
    action: Option<(SharedString, Run)>,
}
impl Toast {
    fn new(tone: Tone, title: impl Into<SharedString>) -> Self {
        let timeout = Duration::from_secs(5);
        Self {
            id: SharedString::default(),
            tone,
            title: title.into(),
            description: None,
            timeout,
            action: None,
        }
    }
    pub fn success(title: impl Into<SharedString>) -> Self {
        Self::new(Tone::Success, title)
    }
    pub fn info(title: impl Into<SharedString>) -> Self {
        Self::new(Tone::Info, title)
    }
    pub fn warning(title: impl Into<SharedString>) -> Self {
        Self::new(Tone::Warning, title)
    }
    pub fn error(title: impl Into<SharedString>) -> Self {
        Self::new(Tone::Error, title).timeout(Duration::from_secs(8))
    }
    pub fn id(mut self, id: impl Into<SharedString>) -> Self {
        self.id = id.into();
        self
    }
    pub fn description(mut self, text: impl Into<SharedString>) -> Self {
        self.description = Some(text.into());
        self
    }
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
    pub fn action(mut self, label: impl Into<SharedString>, run: impl Fn(&mut App) + 'static) -> Self {
        self.action = Some((label.into(), Rc::new(run)));
        self
    }
}

pub struct Toasts {
    items: Vec<(u64, Toast)>,
    next: u64,
    /// The pointer is over them: they spread out and stay.
    hovered: bool,
}
struct AppToasts(Entity<Toasts>);
impl Global for AppToasts {}

pub fn init(cx: &mut App) {
    let toasts = cx.new(|_| Toasts { items: Vec::new(), next: 0, hovered: false });
    cx.set_global(AppToasts(toasts));
}
pub fn toasts(cx: &App) -> Entity<Toasts> {
    cx.global::<AppToasts>().0.clone()
}
pub fn add(toast: Toast, cx: &mut App) {
    toasts(cx).update(cx, |this, cx| {
        let (serial, timeout) = (this.next, toast.timeout);
        this.next += 1;
        this.items.retain(|(_, item)| item.id.is_empty() || item.id != toast.id);
        this.items.push((serial, toast));
        let extra = this.items.len().saturating_sub(LIMIT);
        this.items.drain(..extra);
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(timeout).await;
            while this.read_with(cx, |this, _| this.hovered).unwrap_or(false) {
                cx.background_executor().timer(Duration::from_millis(500)).await;
            }
            let _ = this.update(cx, |this, cx| this.remove(serial, cx));
        })
        .detach();
        cx.notify();
    });
}
pub fn close(id: &str, cx: &mut App) {
    toasts(cx).update(cx, |this, cx| {
        this.items.retain(|(_, item)| item.id != id);
        cx.notify();
    });
}
/// Reports a failed action; a newer failure replaces it.
pub fn report_error(description: impl Into<SharedString>, cx: &mut App) {
    add(Toast::error("Versionstead needs attention").id("action-error").description(description), cx);
}

impl Toasts {
    fn remove(&mut self, serial: u64, cx: &mut Context<Self>) {
        self.items.retain(|(item, _)| *item != serial);
        if self.items.is_empty() {
            self.hovered = false;
        }
        cx.notify();
    }
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}
impl Render for Toasts {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let last = self.items.len().saturating_sub(1);
        div()
            .id("toasts")
            .absolute()
            .bottom(px(16.))
            .right(px(16.))
            .w(px(384.))
            .flex()
            .flex_col()
            .when(self.hovered, |this| this.gap(px(12.)))
            .on_hover(cx.listener(|this, hovered, _, cx| {
                this.hovered = *hovered;
                cx.notify();
            }))
            .children(self.items.iter().enumerate().map(|(index, (serial, toast))| {
                let serial = *serial;
                let icon = match toast.tone {
                    Tone::Success => "circle-check",
                    Tone::Warning => "triangle-alert",
                    Tone::Error => "octagon-x",
                    _ => "info",
                };
                // Behind the newest one only an edge of each older toast shows.
                let behind = !self.hovered && index != last;
                div()
                    .id(("toast", serial))
                    .role(Role::Alert)
                    .aria_label(match &toast.description {
                        Some(description) => format!("{}. {description}", toast.title),
                        None => toast.title.to_string(),
                    })
                    .occlude()
                    .when(behind, |this| {
                        this.h(px(12.)).mx(px(8. * (last - index) as f32)).overflow_hidden().rounded_b_none()
                    })
                    .rounded(px(6.))
                    .border_1()
                    .border_color(look.border)
                    .bg(look.popover)
                    .shadow_lg()
                    .css_blur()
                    .when(!behind, |this| {
                        this.p(px(16.))
                            .flex()
                            .items_center()
                            .gap(px(12.))
                            .child(
                                Glyph::new(icon)
                                    .size(16.)
                                    .when(toast.tone == Tone::Error, |icon| icon.color(look.destructive)),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.))
                                    .font_size(&look, 13.)
                                    .line_height(relative(1.5))
                                    .child(div().medium().child(toast.title.clone()))
                                    .children(
                                        toast
                                            .description
                                            .clone()
                                            .map(|text| div().text_color(look.muted_foreground).child(text)),
                                    ),
                            )
                            .children(toast.action.as_ref().map(|(label, run)| {
                                let run = run.clone();
                                Button::new(("toast-action", serial))
                                    .label(label.clone())
                                    .size(Size::Small)
                                    .on_click(move |_, cx| run(cx))
                            }))
                            .child(
                                Button::new(("toast-close", serial))
                                    .icon("x")
                                    .aria_label("Close toast")
                                    .variant(Variant::Ghost)
                                    .w(px(24.))
                                    .h(px(24.))
                                    .muted()
                                    .on_press(cx.listener(move |this, _, _, cx| this.remove(serial, cx))),
                            )
                    })
            }))
    }
}
