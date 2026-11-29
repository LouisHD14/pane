//! Live previews: hovering a running app's icon shows a small glass popup above it with a DWM thumbnail of each of
//! the app's windows. One worker thread owns the popup, so callers (Tauri commands, the main thread) never wait.

use crate::apps::{AppItem, ThumbButton, WinItem};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmQueryThumbnailSourceSize, DwmRegisterThumbnail, DwmUnregisterThumbnail, DwmUpdateThumbnailProperties,
    DWM_THUMBNAIL_PROPERTIES, DWM_TNP_OPACITY, DWM_TNP_RECTDESTINATION, DWM_TNP_SOURCECLIENTAREAONLY, DWM_TNP_VISIBLE,
};
use windows::Win32::UI::WindowsAndMessaging::IsIconic;

/// One window in the popup. Sizes in CSS px; `body` (relative to the card) is where the thumbnail goes.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Card {
    pub hwnd: isize,
    pub title: String,
    pub active: bool,
    pub rect: [f64; 4],
    pub body: [f64; 4],
    /// DWM draws a live image; false for minimized windows (the page shows the app icon instead).
    pub live: bool,
    /// The app's thumbnail toolbar (play/pause...), drawn in `bar` (relative to the card).
    pub buttons: Vec<ThumbButton>,
    pub bar: [f64; 4],
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Preview {
    pub icon: String,
    pub cards: Vec<Card>,
}

enum Cmd {
    /// `left`/`right`: the icon's edges in CSS px inside `bar`.
    Show { bar: WebviewWindow, monitor: RECT, app: AppItem, left: f64, right: f64 },
    Apps { bar: String, apps: Vec<AppItem> },
    Ready(String),
    Hide,
    /// The mouse is over the apps: build a hidden spare popup now, so the first preview opens at once.
    Warm,
}

static TX: OnceLock<Mutex<Sender<Cmd>>> = OnceLock::new();
/// What the popup shows (its label, the layout), for the page to fetch once it has loaded.
static SHOWING: Mutex<Option<(String, Preview)>> = Mutex::new(None);
static OPEN: AtomicBool = AtomicBool::new(false);
static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// Cursor check while the popup is open; it closes once the cursor was off icon and popup this long.
// shortcut: polls the cursor every 50 ms while a preview is open (like auto-hide); a mouse hook would be event-based
// but runs on every mouse move in every app.
const POLL: Duration = Duration::from_millis(50);
const GRACE: Duration = Duration::from_millis(300);

// Layout in CSS px (the page draws the same boxes). Tight margins, so the popup is mostly window image
// (the user, 2026-11-13: the old 8 px everywhere plus a 22 px title left huge borders around each thumbnail).
const PAD: f64 = 5.0;
const GAP: f64 = 6.0;
const CARD_W: f64 = 216.0;
const INNER: f64 = 4.0;
const TITLE_H: f64 = 18.0;
/// 16:9 of the image box (CARD_W - 2 x INNER), so a maximized window fills it with no bars above and below.
const THUMB_H: f64 = (CARD_W - 2.0 * INNER) * 9.0 / 16.0;
/// Row under the image for thumbnail toolbar buttons, only when a window has some.
const BAR_H: f64 = 28.0;

pub fn start(app: AppHandle) {
    let (tx, rx) = channel();
    if TX.set(Mutex::new(tx)).is_ok() {
        std::thread::spawn(move || run(app, rx));
    }
}

fn send(cmd: Cmd) {
    if let Some(tx) = TX.get() {
        let _ = tx.lock().unwrap_or_else(|e| e.into_inner()).send(cmd);
    }
}

pub fn show(bar: WebviewWindow, monitor: RECT, app: AppItem, left: f64, right: f64) {
    send(Cmd::Show { bar, monitor, app, left, right });
}

/// Builds the spare popup ahead of the first hover (no-op when there is one, or in "Low memory mode").
pub fn warm() {
    send(Cmd::Warm);
}

/// Always sent (cheap): a Show still queued must not open after this.
pub fn hide() {
    send(Cmd::Hide);
}

/// The bar's apps changed: an open preview follows (titles, closed windows).
pub fn apps_changed(bar: &str, apps: &[AppItem]) {
    if OPEN.load(SeqCst) {
        send(Cmd::Apps { bar: bar.to_string(), apps: apps.to_vec() });
    }
}

/// True while a preview is open (auto-hide keeps the bar up meanwhile).
pub fn is_open() -> bool {
    OPEN.load(SeqCst)
}

/// The popup's page has loaded and asks what to show.
pub fn current(label: &str) -> Option<Preview> {
    let showing = SHOWING.lock().unwrap_or_else(|e| e.into_inner());
    showing.as_ref().filter(|(l, _)| l == label).map(|(_, p)| p.clone())
}

/// The page has drawn what it was sent: the popup is made visible now, so it never flashes empty or stale.
pub fn drawn(label: &str) {
    send(Cmd::Ready(label.to_string()));
}

struct Open {
    bar: WebviewWindow,
    monitor: RECT,
    app: AppItem,
    left: f64,
    right: f64,
    popup: WebviewWindow,
    /// The page has loaded (asked for its content).
    ready: bool,
    visible: bool,
    /// Per shown window: (source hwnd, its thumbnail if it has a live image).
    thumbs: Vec<(isize, Option<isize>)>,
    /// Physical px: the hovered icon and the popup.
    anchor: RECT,
    rect: RECT,
    away_since: Option<Instant>,
    /// When the cards were last sent, so a popup still hidden a moment later is shown anyway.
    placed: Instant,
}

/// After this, a placed popup is shown even though its page never said it had drawn the cards: a preview that
/// doesn't appear is worse than one that appears a frame early.
const REVEAL_ANYWAY: Duration = Duration::from_millis(700);

/// A closed popup is kept hidden this long for the next preview (a new page takes a few hundred ms to build,
/// on slower PCs much more, which made previews feel slow); then it's destroyed (a hidden page holds ~30 MB).
const KEEP: Duration = Duration::from_secs(300); // 5 min since 2026-11-29, see main.rs KEEP (issue #23)

/// The hidden popup kept for the next preview, and since when it is unused.
struct Spare {
    popup: WebviewWindow,
    since: Instant,
}

fn run(app: AppHandle, rx: Receiver<Cmd>) {
    let mut open: Option<Open> = None;
    let mut spare: Option<Spare> = None;
    loop {
        // While open: follow the cursor. Idle with a spare: wake up now and then to drop it once unused for long.
        let wait = if open.is_some() { Some(POLL) } else if spare.is_some() { Some(Duration::from_secs(5)) } else { None };
        let cmd = match wait {
            Some(wait) => match rx.recv_timeout(wait) {
                Ok(c) => Some(c),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            },
            None => match rx.recv() {
                Ok(c) => Some(c),
                Err(_) => return,
            },
        };
        if open.is_none() && spare.as_ref().is_some_and(|s| s.since.elapsed() > KEEP) {
            if let Some(s) = spare.take() {
                let _ = s.popup.destroy();
            }
        }
        match cmd {
            Some(Cmd::Show { bar, monitor, app: item, left, right }) => {
                // Same bar: reuse the popup (no new page). Another bar may have another DPI: start over.
                let reuse = open.take_if(|o| o.bar.label() == bar.label());
                close(&app, open.take(), &mut spare);
                open = match reuse {
                    // Hovered the same icon again: already showing it.
                    Some(o) if o.app == item && o.left == left => Some(o),
                    reuse => place(&app, reuse, &mut spare, bar, monitor, item, left, right),
                };
            }
            Some(Cmd::Warm) => {
                if open.is_none() && spare.is_none() && !crate::settings::get().low_memory {
                    match create(&app) {
                        Ok(popup) => spare = Some(Spare { popup, since: Instant::now() }),
                        Err(e) => crate::win::log(&format!("can't prepare the preview: {e}")),
                    }
                } else if let Some(s) = spare.as_mut() {
                    s.since = Instant::now();
                }
            }
            Some(Cmd::Apps { bar, apps }) => {
                if let Some(o) = open.take_if(|o| o.bar.label() == bar) {
                    match apps.into_iter().find(|a| a.id == o.app.id && !a.windows.is_empty()) {
                        Some(a) if same_cards(&a.windows, &o.app.windows) => open = Some(o),
                        Some(a) => {
                            let (bar, monitor, left, right) = (o.bar.clone(), o.monitor, o.left, o.right);
                            open = place(&app, Some(o), &mut spare, bar, monitor, a, left, right);
                        }
                        None => close(&app, Some(o), &mut spare),
                    }
                }
            }
            Some(Cmd::Ready(label)) => {
                if let Some(o) = open.as_mut().filter(|o| o.popup.label() == label) {
                    o.ready = true;
                    reveal(o);
                }
            }
            Some(Cmd::Hide) => close(&app, open.take(), &mut spare),
            None => {}
        }
        if let Some(o) = open.as_mut() {
            if !o.visible && o.placed.elapsed() > REVEAL_ANYWAY {
                o.ready = true;
                reveal(o);
            }
            let here = crate::win::cursor().is_some_and(|p| inside(p, o.anchor, o.rect));
            if here {
                o.away_since = None;
            } else if o.away_since.get_or_insert_with(Instant::now).elapsed() > GRACE {
                close(&app, open.take(), &mut spare);
            }
        }
        OPEN.store(open.is_some(), SeqCst);
    }
}

/// Shows (or updates) the popup for `item` above its icon. None if there is nothing to show.
#[allow(clippy::too_many_arguments)]
fn place(
    app: &AppHandle,
    reuse: Option<Open>,
    spare: &mut Option<Spare>,
    bar: WebviewWindow,
    monitor: RECT,
    item: AppItem,
    left: f64,
    right: f64,
) -> Option<Open> {
    if item.windows.is_empty() {
        close(app, reuse, spare);
        return None;
    }
    let mut o = match reuse {
        Some(o) => o,
        None => {
            // The kept page (already loaded) if there is one: it shows itself once it drew the new cards.
            let popup = match spare.take().map(|s| Ok(s.popup)).unwrap_or_else(|| create(app)) {
                Ok(p) => p,
                Err(e) => {
                    crate::win::log(&format!("can't open the preview: {e}"));
                    return None;
                }
            };
            Open {
                bar: bar.clone(),
                monitor,
                app: item.clone(),
                left,
                right,
                popup,
                ready: false,
                visible: false,
                thumbs: Vec::new(),
                anchor: RECT::default(),
                rect: RECT::default(),
                away_since: None,
                placed: Instant::now(),
            }
        }
    };
    let (Ok(dest), Ok(bar_pos), Ok(bar_size)) = (o.popup.hwnd(), bar.outer_position(), bar.outer_size()) else {
        close(app, Some(o), spare);
        return None;
    };
    let dest = HWND(dest.0);
    // Minimized windows have no current image (DWM would show an empty frame): those get the app icon.
    let wanted: Vec<(isize, bool)> =
        item.windows.iter().map(|w| (w.hwnd, !unsafe { IsIconic(HWND(w.hwnd as _)) }.as_bool())).collect();
    // Same windows as shown (only a title or focus changed, e.g. a terminal's spinning title): keep the
    // thumbnails, so the live images don't flicker on every change.
    if !o.thumbs.iter().map(|(h, t)| (*h, t.is_some())).eq(wanted.iter().copied()) {
        unregister(&mut o.thumbs);
        o.thumbs = wanted
            .iter()
            .map(|&(h, live)| (h, live.then(|| unsafe { DwmRegisterThumbnail(dest, HWND(h as _)) }.ok()).flatten()))
            .collect();
    }
    let thumbs: Vec<Option<isize>> = o.thumbs.iter().map(|(_, t)| *t).collect();
    let sizes: Vec<Option<(f64, f64)>> = thumbs
        .iter()
        .map(|t| {
            let size = unsafe { DwmQueryThumbnailSourceSize((*t)?) }.ok()?;
            (size.cx > 0 && size.cy > 0).then_some((size.cx as f64, size.cy as f64))
        })
        .collect();

    let scale = bar.scale_factor().unwrap_or(1.0);
    let margin = (8.0 * scale).round() as i32;
    let max_w = ((monitor.right - monitor.left - 2 * margin) as f64 / scale).max(CARD_W);
    let (w, h, slots) = layout(&sizes, max_w, item.windows.iter().any(|w| !w.buttons.is_empty()));
    let (pw, ph) = ((w * scale).round() as i32, (h * scale).round() as i32);
    let anchor = RECT {
        left: bar_pos.x + (left * scale).round() as i32,
        right: bar_pos.x + (right * scale).round() as i32,
        top: bar_pos.y,
        bottom: bar_pos.y + bar_size.height as i32,
    };
    // max(lo): clamp panics when the popup is wider than the room (rounding), which would kill the worker.
    let lo = monitor.left + margin;
    let x = ((anchor.left + anchor.right) / 2 - pw / 2).clamp(lo, (monitor.right - margin - pw).max(lo));
    let y = bar_pos.y - ph - margin;
    // Position first: moving onto a monitor with another DPI rescales the window, the size then fixes it.
    let _ = o.popup.set_position(PhysicalPosition::new(x, y));
    let _ = o.popup.set_size(PhysicalSize::new(pw as u32, ph as u32));

    let px = |v: f64| (v * scale).round() as i32;
    for (t, slot) in thumbs.iter().zip(&slots) {
        let (Some(t), Some([tx, ty, tw, th])) = (t, slot.thumb) else { continue };
        let props = DWM_THUMBNAIL_PROPERTIES {
            dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE | DWM_TNP_OPACITY | DWM_TNP_SOURCECLIENTAREAONLY,
            rcDestination: RECT { left: px(tx), top: px(ty), right: px(tx + tw), bottom: px(ty + th) },
            opacity: 255,
            fVisible: true.into(),
            fSourceClientAreaOnly: false.into(),
            ..Default::default()
        };
        let _ = unsafe { DwmUpdateThumbnailProperties(*t, &props) };
    }

    let preview = Preview {
        icon: item.icon.clone(),
        cards: item
            .windows
            .iter()
            .zip(slots)
            .map(|(w, s)| Card {
                hwnd: w.hwnd,
                title: w.title.clone(),
                active: w.active,
                rect: s.card,
                body: s.body,
                live: s.thumb.is_some(),
                buttons: w.buttons.clone(),
                bar: s.bar,
            })
            .collect(),
    };
    let label = o.popup.label().to_string();
    *SHOWING.lock().unwrap_or_else(|e| e.into_inner()) = Some((label.clone(), preview.clone()));
    let _ = app.emit_to(label.as_str(), "preview", &preview);
    (o.bar, o.monitor, o.app, o.left, o.right) = (bar, monitor, item, left, right);
    (o.anchor, o.rect, o.away_since) = (anchor, RECT { left: x, top: y, right: x + pw, bottom: y + ph }, None);
    o.placed = Instant::now();
    reveal(&mut o);
    Some(o)
}

/// Shows the popup without taking the focus, once its page is there.
fn reveal(o: &mut Open) {
    if o.ready && !o.visible {
        if let Ok(h) = o.popup.hwnd() {
            crate::win::show_async(HWND(h.0), true);
            o.visible = true;
        }
    }
}

fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let label = format!("preview-{}", COUNTER.fetch_add(1, SeqCst));
    let popup = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Pane")
        .additional_browser_args(crate::browser_args())
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .build()?;
    crate::win::set_glass(HWND(popup.hwnd()?.0), crate::settings::get().tint());
    Ok(popup)
}

/// Thumbnails off, popup hidden and kept as the spare for the next preview (destroyed in "Low memory mode", or
/// when there is a spare already).
fn close(app: &AppHandle, open: Option<Open>, spare: &mut Option<Spare>) {
    let Some(mut o) = open else { return };
    unregister(&mut o.thumbs);
    if let Ok(h) = o.popup.hwnd() {
        crate::win::show_async(HWND(h.0), false);
    }
    if spare.is_none() && !crate::settings::get().low_memory {
        // Emptied while hidden, so it never shows the last app's cards when it's used again.
        let _ = app.emit_to(o.popup.label(), "preview", None::<Preview>);
        *spare = Some(Spare { popup: o.popup, since: Instant::now() });
    } else {
        let _ = o.popup.destroy();
    }
    *SHOWING.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let _ = app.emit_to(o.bar.label(), "preview-closed", ());
}

fn unregister(thumbs: &mut Vec<(isize, Option<isize>)>) {
    for t in thumbs.drain(..).filter_map(|(_, t)| t) {
        let _ = unsafe { DwmUnregisterThumbnail(t) };
    }
}

/// What the popup shows of the windows is unchanged (badges and progress are the bar's business: a download
/// shouldn't redraw an open preview every few percent).
fn same_cards(a: &[WinItem], b: &[WinItem]) -> bool {
    let card = |w: &WinItem| (w.hwnd, w.title.clone(), w.active, w.buttons.clone());
    a.iter().map(card).eq(b.iter().map(card))
}

/// The cursor counts as "still here" over the icon, the popup, and the gap between them.
pub fn inside((x, y): (i32, i32), anchor: RECT, popup: RECT) -> bool {
    let within = |r: RECT| x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    let bridge = RECT { left: anchor.left.max(popup.left), right: anchor.right.min(popup.right), top: popup.bottom, bottom: anchor.top };
    within(anchor) || within(popup) || within(bridge)
}

#[derive(Debug, PartialEq)]
struct Slot {
    /// x, y, w, h in the popup.
    card: [f64; 4],
    /// The thumbnail area, relative to the card.
    body: [f64; 4],
    /// The live image, relative to the popup (aspect kept, centred in the body), if the window has one.
    thumb: Option<[f64; 4]>,
    /// The toolbar row under the body, relative to the card (zero height without toolbars).
    bar: [f64; 4],
}

/// Cards side by side for windows of the given source sizes; shrunk to fit `max_w`. `toolbar`: a window has
/// thumbnail buttons, so every card gets a row for them (cards stay the same height). Returns (width, height, slots).
// shortcut: one row only; dozens of windows get small cards. A second row would need a smarter layout.
fn layout(sizes: &[Option<(f64, f64)>], max_w: f64, toolbar: bool) -> (f64, f64, Vec<Slot>) {
    let n = sizes.len() as f64;
    let natural = 2.0 * PAD + n * CARD_W + (n - 1.0).max(0.0) * GAP;
    let s = (max_w / natural).min(1.0);
    let bar_h = if toolbar { BAR_H } else { 0.0 };
    let card_h = 2.0 * INNER + TITLE_H + THUMB_H + bar_h;
    let (bw, bh) = (CARD_W - 2.0 * INNER, THUMB_H);
    let slots = sizes
        .iter()
        .enumerate()
        .map(|(i, size)| {
            let (x, y) = (PAD + i as f64 * (CARD_W + GAP), PAD);
            let (bx, by) = (INNER, INNER + TITLE_H);
            let thumb = size.map(|(sw, sh)| {
                let k = (bw / sw).min(bh / sh).min(1.0);
                let (tw, th) = (sw * k, sh * k);
                [x + bx + (bw - tw) / 2.0, y + by + (bh - th) / 2.0, tw, th].map(|v| v * s)
            });
            Slot {
                card: [x, y, CARD_W, card_h].map(|v| v * s),
                body: [bx, by, bw, bh].map(|v| v * s),
                thumb,
                bar: [bx, by + bh, bw, bar_h].map(|v| v * s),
            }
        })
        .collect();
    (natural * s, (2.0 * PAD + card_h) * s, slots)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_keep_aspect_and_fit() {
        let (w, h, slots) = layout(&[Some((1600.0, 900.0)), None], 10_000.0, false);
        assert_eq!((w, h), (2.0 * PAD + 2.0 * CARD_W + GAP, 2.0 * PAD + 2.0 * INNER + TITLE_H + THUMB_H));
        assert_eq!(slots[0].bar[3], 0.0, "no toolbar row");
        // 16:9 in a 200 x 124 box: full width, centred vertically.
        // 16:9 in the 16:9 image box: it fills it exactly, no dead space above or below.
        let [x, y, tw, th] = slots[0].thumb.unwrap();
        assert_eq!((x, tw, th), (PAD + INNER, CARD_W - 2.0 * INNER, THUMB_H));
        assert_eq!(y, PAD + INNER + TITLE_H);
        assert_eq!(slots[1].card[0], PAD + CARD_W + GAP);
        assert_eq!(slots[1].thumb, None, "minimized: no live image");
        // Small windows aren't blown up.
        assert_eq!(layout(&[Some((100.0, 50.0))], 10_000.0, false).2[0].thumb.unwrap()[2..], [100.0, 50.0]);
        // Too many for the screen: everything shrinks to fit.
        let (w, _, slots) = layout(&vec![Some((800.0, 600.0)); 20], 1000.0, false);
        assert!((w - 1000.0).abs() < 1e-9 && slots[19].card[0] + slots[19].card[2] < 1000.0);
        // Thumbnail buttons: a row under the image, the image itself doesn't move.
        let (_, tall, with_bar) = layout(&[Some((1600.0, 900.0))], 10_000.0, true);
        assert_eq!(tall, h + BAR_H);
        assert_eq!(with_bar[0].thumb, layout(&[Some((1600.0, 900.0))], 10_000.0, false).2[0].thumb);
        assert_eq!(with_bar[0].bar, [INNER, INNER + TITLE_H + THUMB_H, CARD_W - 2.0 * INNER, BAR_H]);
    }

    #[test]
    fn progress_and_badges_dont_redraw_the_preview() {
        let w = WinItem {
            hwnd: 1,
            title: "Download".into(),
            active: false,
            badge: String::new(),
            badge_tip: String::new(),
            flashing: false,
            progress: None,
            buttons: vec![],
        };
        let busy = WinItem { progress: Some(crate::apps::Progress { state: "normal", value: 0.4 }), badge: "x".into(), ..w.clone() };
        assert!(same_cards(&[w.clone()], &[busy]));
        assert!(!same_cards(&[w.clone()], &[WinItem { title: "Done".into(), ..w }]));
    }

    #[test]
    fn cursor_may_cross_the_gap() {
        let anchor = RECT { left: 100, top: 500, right: 140, bottom: 548 };
        let popup = RECT { left: 0, top: 300, right: 300, bottom: 490 };
        assert!(inside((120, 520), anchor, popup)); // on the icon
        assert!(inside((10, 310), anchor, popup)); // on the popup
        assert!(inside((120, 495), anchor, popup)); // between them
        assert!(!inside((10, 495), anchor, popup)); // beside the gap
        assert!(!inside((200, 520), anchor, popup)); // next icon
    }
}
