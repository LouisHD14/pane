import { invoke } from "@tauri-apps/api/core";
import { Menu, type MenuItemOptions, type PredefinedMenuItemOptions } from "@tauri-apps/api/menu";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { mountStatus, renderStatus, type Status } from "./status";
import { renderTray, type TrayIcon } from "./tray";
import { mountMedia, renderMedia, type NowPlaying } from "./media";
import { agentsPage } from "./sessions";
import { dockerPage, renderDocker, type Docker } from "./docker";
import { eggPage } from "./egg";
import { closeOnBlur } from "./popup";
import { renderWeather, type Report as WeatherReport } from "./weather";
import { renderUsage, type Usage } from "./usage";
import { once, replay } from "./anim";
import { renderClaude, renderCodex, setClaudeLogo, type ClaudeUsage, type CodexUsage } from "./claude";
import { applyTint } from "./tint";
import { menuPage, type Settings } from "./menu";
import { reorderPins } from "./reorder";
import { arrangeElements } from "./arrange";
import { settingsPage } from "./settings";
import { mountExtras, wheelSteps } from "./extras";

type Progress = { state: "normal" | "paused" | "error" | "indeterminate"; value: number };
type WinItem = {
  hwnd: number;
  title: string;
  active: boolean;
  badge: string;
  badge_tip: string;
  flashing: boolean;
  progress: Progress | null;
};
/** `note`: notifications waiting in Windows' notification centre, or a Store app's badge ("3", "99+", "•"). */
type AppItem = { id: string; name: string; icon: string; pinned: boolean; windows: WinItem[]; note: string };
type Item = MenuItemOptions | PredefinedMenuItemOptions;

/** Widget and element switches hide their part with a class on <body> (it keeps updating, it's just not shown). */
const WIDGETS = [
  "media", "claude", "codex", "usage", "weather", "docker",
  "start", "tray", "network", "volume", "battery", "clock", "date", "awake", "desktops", "notes",
] as const;
let settings: Settings | null = null;
/** The bar page's element order (arrange.ts); other pages have none. */
let arrange: ReturnType<typeof arrangeElements> | null = null;
function applySettings(s: Settings) {
  settings = s;
  arrange?.set(s.element_order);
  for (const w of WIDGETS) document.body.classList.toggle(`no-${w}`, !s[`show_${w}`]);
  document.body.classList.toggle("fill", s.fill);
  document.body.classList.toggle("blend", s.blend && !s.fill);
  if (!s.adaptive_color && !s.blend) applyTint(null);
}

/** Bar contents scale with the bar height (settings.rs `Size::height`; 48 px is what the CSS sizes are for). */
const ZOOM = { small: 40 / 48, normal: 1, large: 56 / 48 };

/** Glass lightness (50 = the original look; Rust changes the acrylic tint) and bar size, on every page. */
function applyLook(s: Settings) {
  const root = document.documentElement.style;
  // Lighter: a white sheen over the glass. Darker: only the app-colour floor's slab needs a shade (no acrylic under it).
  root.setProperty("--wash", String((Math.max(0, s.glass - 50) / 50) * 0.2));
  root.setProperty("--shade", String((Math.max(0, 50 - s.glass) / 50) * 0.4));
  // Opacity (Rust scales the acrylic tint): the app-colour slab, which has no acrylic, gets clearer or more solid.
  const opacity = s.opacity ?? 50;
  root.setProperty("--frost", String(Math.min(1, opacity / 50)));
  root.setProperty("--solid", String((Math.max(0, opacity - 50) / 50) * 0.85));
  root.setProperty("--bar-zoom", String(ZOOM[s.size] ?? 1));
}

const me = getCurrentWebviewWindow();
const $ = (id: string) => document.getElementById(id)!;

invoke<Settings>("get_settings").then(applyLook);
me.listen<Settings>("settings", (e) => applyLook(e.payload));

// The popups ("hidden icons", Pane menu, window preview) and the settings window load the same page; the window
// label tells them apart from a bar.
if (me.label.startsWith("overflow-")) overflowPage();
else if (me.label.startsWith("menu-")) menuPage();
else if (me.label.startsWith("preview-")) previewPage();
else if (me.label.startsWith("docker-")) dockerPage();
else if (me.label.startsWith("egg-")) eggPage();
else if (me.label.startsWith("agents-")) agentsPage();
else if (me.label === "settings") settingsPage();
else barPage();

type ThumbButton = { id: number; icon: string; tip: string; enabled: boolean; inert: boolean; flat: boolean; dismiss: boolean };
type Card = {
  hwnd: number;
  title: string;
  active: boolean;
  rect: number[];
  body: number[];
  live: boolean;
  buttons: ThumbButton[];
  bar: number[];
};
type Preview = { icon: string; cards: Card[] };

/** Window previews above an app icon. Rust lays out the cards and DWM draws the live images into each `body`. */
function previewPage() {
  document.body.classList.add("preview");
  const px = (el: HTMLElement, [x, y, w, h]: number[]) =>
    Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
  const closeWindow = (c: Card) => invoke("close_window", { hwnd: c.hwnd });
  // The app's own buttons (play/pause/next...), like under Windows' previews; a click reaches the app as WM_COMMAND.
  const toolbar = (c: Card) => {
    const bar = Object.assign(document.createElement("div"), { className: "card-buttons" });
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", `${c.title} controls`);
    px(bar, c.bar);
    bar.append(
      ...c.buttons.map((t) => {
        const b = Object.assign(document.createElement("button"), { className: "thumb-button", title: t.tip, disabled: !t.enabled });
        b.setAttribute("aria-label", t.tip || `Button ${t.id}`);
        b.classList.toggle("flat", t.flat);
        if (t.icon) b.append(Object.assign(document.createElement("img"), { src: t.icon, alt: "" }));
        if (t.inert) {
          b.classList.add("inert");
          b.tabIndex = -1;
        } else {
          b.onclick = () => {
            invoke("thumb_button", { hwnd: c.hwnd, id: t.id });
            if (t.dismiss) invoke("hide_preview");
          };
        }
        return b;
      }),
    );
    return bar;
  };
  // Rust shows the popup once the page has the cards (a kept popup is reused for the next app). Told right
  // after the DOM is written, never from requestAnimationFrame: the popup is still hidden at that point and a
  // hidden page gets no frames, so waiting for one meant most previews never showed at all (2026-11-13).
  const drawn = () => invoke("preview_drawn");
  // One element per window, kept across updates and keyed by its hwnd. Rebuilding every card on each update
  // threw away the button under the mouse, so a click on ✕ (or a card) that landed while a title changed did
  // nothing — and titles change often, which is what made it feel random (reported 2026-11-13).
  const cards = new Map<number, HTMLElement>();

  const build = (hwnd: number) => {
    const card = Object.assign(document.createElement("div"), { className: "card" });
    const main = Object.assign(document.createElement("button"), { className: "card-main" });
    const title = Object.assign(document.createElement("span"), { className: "card-title" });
    const body = document.createElement("div");
    main.append(title, body);
    const close = Object.assign(document.createElement("button"), { className: "card-close", textContent: "✕", title: "Close window" });
    card.append(main, close);
    main.onclick = () => invoke("focus_window", { hwnd });
    close.onclick = (e) => {
      e.stopPropagation();
      invoke("close_window", { hwnd });
    };
    // Middle-click closes the window, like on Windows' previews (and never starts autoscroll).
    card.addEventListener("mousedown", (e) => e.button === 1 && e.preventDefault());
    card.addEventListener("auxclick", (e) => e.button === 1 && invoke("close_window", { hwnd }));
    return card;
  };

  /** Writes a card's current state into its (reused) element. */
  const update = (card: HTMLElement, c: Card, icon: string) => {
    card.classList.toggle("active", c.active);
    px(card, c.rect);
    const main = card.querySelector<HTMLElement>(".card-main")!;
    const title = card.querySelector<HTMLElement>(".card-title")!;
    const body = main.lastElementChild as HTMLElement;
    if (main.title !== c.title) {
      main.title = c.title;
      main.setAttribute("aria-label", `Switch to ${c.title}`);
      title.textContent = c.title;
      card.querySelector(".card-close")!.setAttribute("aria-label", `Close ${c.title}`);
    }
    Object.assign(title.style, { height: `${c.body[1]}px`, lineHeight: `${c.body[1]}px` });
    body.className = c.live ? "card-body" : "card-body minimized";
    px(body, c.body);
    const img = body.querySelector("img");
    if (!c.live && icon) {
      if (!img) body.append(Object.assign(document.createElement("img"), { src: icon, alt: "" }));
    } else img?.remove();
    // The app's toolbar is rebuilt only when its buttons change, so one under the mouse stays clickable.
    const want = c.buttons.map((t) => `${t.id}:${t.enabled}:${t.icon.length}`).join(",");
    let bar = card.querySelector<HTMLElement>(".card-buttons");
    if (bar && bar.dataset.of !== want) {
      bar.remove();
      bar = null;
    }
    if (c.buttons.length && !bar) {
      bar = toolbar(c);
      bar.dataset.of = want;
      card.append(bar);
    }
    if (bar) px(bar, c.bar);
  };

  const show = (p: Preview | null) => {
    if (!p) {
      // Emptied while hidden, for the next use.
      cards.clear();
      document.body.replaceChildren();
      return;
    }
    if (!document.body.children.length) replay(document.body, "preview-in"); // fresh, not an update
    const next = p.cards.map((c) => {
      let card = cards.get(c.hwnd);
      if (!card) cards.set(c.hwnd, (card = build(c.hwnd)));
      update(card, c, p.icon);
      return card;
    });
    for (const [hwnd, card] of [...cards]) {
      if (!p.cards.some((c) => c.hwnd === hwnd)) {
        card.remove();
        cards.delete(hwnd);
      }
    }
    // Touch the DOM only when the order changed: re-inserting an element cancels a click in progress.
    if (next.length !== document.body.children.length || next.some((el, i) => document.body.children[i] !== el)) {
      document.body.replaceChildren(...next);
    }
    drawn();
  };
  // Listen first: Rust may send the layout right after get_preview answered "nothing yet".
  me.listen<Preview>("preview", (e) => show(e.payload)).then(() => invoke<Preview | null>("get_preview").then(show));
  document.addEventListener("keydown", (e) => e.key === "Escape" && invoke("hide_preview"));
}

/** Popup above the ^ arrow with the tray icons that aren't promoted to the bar. */
function overflowPage() {
  document.body.classList.add("overflow");
  const box = Object.assign(document.createElement("div"), { id: "hidden-icons", className: "hidden-icons" });
  document.body.replaceChildren(box);
  // Rust shows the popup once it knows the real size, centred over the arrow (only while it is open).
  const fit = () => invoke("fit_popup", { width: box.offsetWidth, height: box.offsetHeight, centered: true });
  const show = (icons: TrayIcon[]) => {
    renderTray(box, icons.filter((t) => !t.promoted));
    // Icons drop in one after another when the popup opens.
    [...box.children].forEach((b, i) => ((b as HTMLElement).style.animationDelay = `${i * 25}ms`));
    fit();
  };
  const refresh = () => invoke<TrayIcon[]>("get_tray").then(show);
  refresh();
  me.listen<TrayIcon[]>("tray", (e) => show(e.payload));
  me.listen("popup-open", refresh); // a kept popup opened again
  window.addEventListener("focus", () => replay(document.body, "open"));
  // Close like a Windows flyout: when focus goes elsewhere (also when an app opens its tray menu).
  const close = closeOnBlur();
  document.addEventListener("keydown", (e) => e.key === "Escape" && close());
}

function barPage() {
  // --- Clock: Windows locale decides the format, e.g. "Mi., 11. Nov." / "Wed, Nov 11".
  const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  // --- Entrance: the bar rises and a light sweeps over the glass, at start and whenever Pane is shown again.
  const enter = () => {
    replay(document.querySelector(".bar")!, "enter");
    replay(document.body, "shine");
  };
  enter();
  me.listen("shown", enter);
  // Auto-hide: the window slides (Rust); the contents settle in a short cascade on the way up and dip on the way down.
  me.listen<{ show: boolean; ms: number }>("slide", (e) => {
    const bar = document.querySelector<HTMLElement>(".bar")!;
    bar.style.setProperty("--slide-ms", `${Math.max(e.payload.ms, 1)}ms`);
    bar.classList.remove(e.payload.show ? "depart" : "arrive");
    replay(bar, e.payload.show ? "arrive" : "depart");
  });
  // The dip outlasts the slide down a little (CSS), so it's undone only once the window is hidden; the bar never
  // comes back dimmed, also when it is shown without a slide (settings changed, Pane shown again).
  document.querySelector(".bar")!.addEventListener("animationend", (e) => {
    if ((e as AnimationEvent).animationName === "let-go") document.querySelector(".bar")!.classList.remove("depart");
  });

  const tick = () => {
    const now = new Date();
    $("date").textContent = dateFmt.format(now);
    const time = timeFmt.format(now);
    if ($("time").textContent && $("time").textContent !== time) once($("time"), "tick");
    $("time").textContent = time;
    // Wake up again right after the next full minute, not every second.
    setTimeout(tick, 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
  };
  tick();

  // --- Apps: pinned + running, each bar shows the windows on its own monitor.
  let apps: AppItem[] = [];
  let pending: AppItem[] | null = null; // came in during a drag, shown when it ends
  const renderApps = (list: AppItem[]) => {
    if (reorder.dragging()) return void (pending = list);
    const box = $("apps");
    const firstPaint = !box.children.length;
    apps = list;
    // Reuse the buttons (keyed by app id) so indicators slide and only new/closed apps animate.
    const current = [...box.querySelectorAll<HTMLElement>(".app:not(.leave)")];
    const old = new Map(current.map((b) => [b.dataset.id!, b]));
    const next = list.map((app) => {
      const b = old.get(app.id) ?? document.createElement("button");
      if (!old.delete(app.id) && !firstPaint) once(b, "enter");
      updateAppButton(b, app);
      b.onmouseenter = () => hoverApp(b);
      b.onmouseleave = () => clearTimeout(hoverTimer);
      return b;
    });
    // Closed apps shrink away at their old spot, then go.
    for (const b of old.values()) {
      next.splice(Math.min(current.indexOf(b), next.length), 0, b);
      b.classList.add("leave");
      b.addEventListener("animationend", () => b.remove(), { once: true });
    }
    // Touch the DOM only if the order changed: re-inserting restarts running animations.
    if (next.length !== box.children.length || next.some((b, i) => box.children[i] !== b)) box.replaceChildren(...next);
  };
  // Pinned apps are dragged into Pane's own order (Rust saves it and sends it to every bar).
  const reorder = reorderPins($("apps"), {
    start: () => closePreview(),
    end: () => {
      const list = pending;
      pending = null;
      if (list) renderApps(list);
    },
    save: (order) => invoke("set_pin_order", { order }),
  });
  // The other elements (widgets, system load, tray, status icons, clock) are dragged along their side of the bar.
  arrange = arrangeElements(document.querySelector<HTMLElement>(".bar")!, {
    start: () => closePreview(),
    save: (order) => invoke("set_element_order", { order }),
  });
  if (settings) arrange.set(settings.element_order);
  invoke<AppItem[]>("get_apps").then(renderApps);
  me.listen<AppItem[]>("apps", (e) => renderApps(e.payload));

  // --- Live preview after a short hover on a running app; quicker when one is already open (moving along the
  // icons). Rust closes it once the mouse has left icon and popup for a moment.
  let hoverTimer = 0;
  let previewOpen = false;
  const hoverApp = (b: HTMLElement) => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      const app = apps.find((a) => a.id === b.dataset.id);
      if (!app?.windows.length || !b.matches(":hover") || reorder.dragging()) return;
      const r = b.getBoundingClientRect();
      previewOpen = true;
      invoke("show_preview", { id: app.id, left: r.left, right: r.right });
    }, previewOpen ? 120 : 400);
  };
  me.listen("preview-closed", () => (previewOpen = false));
  // Getting near the apps prepares a preview page, so the first preview doesn't wait for one to be built.
  let warmed = 0;
  $("apps").addEventListener("mouseenter", () => {
    if (Date.now() - warmed > 30_000) {
      warmed = Date.now();
      invoke("warm_preview");
    }
  });
  const closePreview = () => {
    clearTimeout(hoverTimer);
    if (previewOpen) invoke("hide_preview");
  };
  $("apps").addEventListener("click", closePreview);
  // Scroll on an app icon: step through that app's windows (the next one comes to the front).
  const overApp = (e: WheelEvent) => apps.find((a) => a.id === (e.target as HTMLElement).closest<HTMLElement>(".app")?.dataset.id);
  wheelSteps(
    $("apps"),
    (e) => (settings?.wheel ?? true) && !!overApp(e)?.windows.length,
    (dir, e) => {
      const wins = overApp(e)?.windows ?? [];
      const i = wins.findIndex((w) => w.active);
      const next = wins[i < 0 ? (dir > 0 ? 0 : wins.length - 1) : (i + dir + wins.length) % wins.length];
      if (next && !next.active) invoke("focus_window", { hwnd: next.hwnd });
    },
  );

  // --- Tray: promoted icons on the bar, the rest behind the ^ arrow.
  const showTray = (icons: TrayIcon[]) => {
    renderTray($("tray"), icons.filter((t) => t.promoted));
    $("overflow").hidden = !icons.some((t) => !t.promoted);
  };
  invoke<TrayIcon[]>("get_tray").then(showTray);
  me.listen<TrayIcon[]>("tray", (e) => showTray(e.payload));
  // Hovering a popup button builds its page, so the click itself opens it at once.
  const warmOnHover = (el: HTMLElement, kind: string) => {
    let warmed = 0;
    el.addEventListener("mouseenter", () => {
      if (Date.now() - warmed > 30_000) {
        warmed = Date.now();
        invoke("warm_popup", { kind });
      }
    });
  };
  warmOnHover($("overflow"), "overflow");
  $("overflow").addEventListener("click", () => {
    const r = $("overflow").getBoundingClientRect();
    invoke("open_overflow", { clientX: r.left + r.width / 2 });
  });

  // --- Status icons (network, volume, battery) open Windows Quick Settings.
  mountStatus($("status"));

  // --- Now Playing (Spotify, browsers, any app using Windows media controls).
  mountMedia($("media"));
  const playing = (np: NowPlaying | null) => renderMedia($("media"), np);
  invoke<NowPlaying | null>("get_media").then(playing);
  me.listen<NowPlaying | null>("media", (e) => playing(e.payload));

  // --- Claude plan usage (5-hour and weekly limit); a click opens the usage page on claude.ai.
  invoke<ClaudeUsage | null>("get_claude").then((u) => renderClaude($("claude"), u));
  invoke<string>("claude_icon").then((url) => url && setClaudeLogo(url));
  me.listen<ClaudeUsage | null>("claude", (e) => renderClaude($("claude"), e.payload));
  $("claude").addEventListener("click", () => invoke($("claude").classList.contains("relogin") ? "open_claude_login" : "open_claude_usage"));
  // Resting on it shows the open Claude Code sessions (and the limits) in a popup instead of a tooltip.
  warmOnHover($("claude"), "agents");
  let agentsTimer = 0;
  $("claude").addEventListener("mouseenter", () => {
    agentsTimer = window.setTimeout(() => {
      const r = $("claude").getBoundingClientRect();
      invoke("open_agents", { left: r.left, right: r.right });
    }, 300);
  });
  $("claude").addEventListener("mouseleave", () => clearTimeout(agentsTimer));

  // --- Codex plan usage (shown when the Codex CLI is logged in with ChatGPT); a click opens chatgpt.com's usage.
  invoke<CodexUsage | null>("get_codex").then((u) => renderCodex($("codex"), u));
  me.listen<CodexUsage | null>("codex", (e) => renderCodex($("codex"), e.payload));
  $("codex").addEventListener("click", () => invoke($("codex").classList.contains("relogin") ? "open_codex_login" : "open_codex_usage"));

  // --- Docker: running containers while Docker runs; a click shows them all in a popup.
  invoke<Docker | null>("get_docker").then((d) => renderDocker($("docker"), d));
  me.listen<Docker | null>("docker", (e) => renderDocker($("docker"), e.payload));
  warmOnHover($("docker"), "docker");
  $("docker").addEventListener("click", () => {
    const r = $("docker").getBoundingClientRect();
    invoke("open_docker", { clientX: r.left + r.width / 2 });
  });

  // --- Settings (right-click menu) and the adaptive colour of the apps above the bar.
  invoke<Settings>("get_settings").then(applySettings);
  me.listen<Settings>("settings", (e) => applySettings(e.payload));
  me.listen<([number, number, number] | null)[] | null>("tint", (e) => applyTint(settings?.adaptive_color || settings?.blend ? e.payload : null));

  // --- Weather under the time; a click opens the Windows Widgets board with the full forecast.
  invoke<WeatherReport | null>("get_weather").then((w) => renderWeather($("weather"), w));
  me.listen<WeatherReport | null>("weather", (e) => renderWeather($("weather"), e.payload));
  $("weather").addEventListener("click", () => invoke("open_widgets"));

  mountExtras(() => settings?.wheel ?? true);

  invoke<Status>("get_status").then((s) => renderStatus($("status"), s));
  me.listen<Status>("status", (e) => renderStatus($("status"), e.payload));

  $("start").addEventListener("click", () => invoke("open_start"));
  $("status").addEventListener("click", (e) => {
    const open = (e.target as HTMLElement).closest<HTMLElement>("[data-open]")?.dataset.open;
    if (open === "volume-mixer") invoke("open_volume_mixer");
    else if (open) invoke("open_quick_settings");
  });

  // --- CPU / GPU / RAM and network speed; a click opens Task Manager.
  me.listen<Usage>("usage", (e) => renderUsage($("usage"), e.payload));
  $("usage").addEventListener("click", () => invoke("open_task_manager"));
  $("clock").addEventListener("click", () => invoke("open_notifications"));

  // --- A one-off notice pill (e.g. a window running as administrator ignoring clicks); a click dismisses it.
  me.listen<{ text: string; tip: string }>("notice", (e) => {
    const pill = $("notice");
    pill.textContent = e.payload.text;
    pill.title = e.payload.tip;
    pill.setAttribute("aria-label", e.payload.tip.split("\n").join(". "));
    if (pill.hidden) {
      pill.hidden = false;
      once(pill, "pop-in");
    }
  });
  $("notice").addEventListener("click", () => ($("notice").hidden = true));

  // --- Update: a pill when GitHub has a newer Pane; click installs it (Pane restarts).
  me.listen<{ version: string; notes: string }>("update", (e) => showUpdate(e.payload.version, e.payload.notes));
  $("update").addEventListener("click", async () => {
    const pill = $("update");
    const text = pill.textContent;
    pill.textContent = "Updating…";
    await invoke("install_update").catch(() => (pill.textContent = text));
  });

  // --- Double-click on an empty part of the bar: what the settings say (a terminal, an app, the desktop, …).
  document.addEventListener("dblclick", (e) => {
    if (reorder.dragging() || arrange?.dragging()) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input, a, .app, [data-move], .tray, .media")) return;
    invoke("void_action");
  });

  // --- Right-click: app menu on an app icon, Pane menu (own popup, menu.ts) everywhere else (tray icons handle their own).
  document.addEventListener("contextmenu", async (e) => {
    e.preventDefault();
    if (reorder.dragging() || arrange?.dragging()) return;
    closePreview();
    const id =(e.target as HTMLElement).closest<HTMLElement>(".app")?.dataset.id;
    const app = apps.find((a) => a.id === id);
    if (!app) return invoke(knock() ? "open_egg" : "open_menu", { clientX: e.clientX });
    // Auto-hide keeps the bar up while any menu is open (Rust sees the menu window), no hold needed here.
    const menu = await Menu.new({ items: appMenu(app) });
    await menu.popup();
  });
}

/** Five right-clicks on an empty spot, each within 2 s of the last. */
let knocks = 0;
let lastKnock = 0;
function knock(): boolean {
  const now = Date.now();
  knocks = now - lastKnock < 2000 ? knocks + 1 : 1;
  lastKnock = now;
  if (knocks < 5) return false;
  knocks = 0;
  return true;
}

/** App id -> the badge (data URL) the user cleared with "Clear notifications". */
const clearedBadges = new Map<string, string>();

/** Fills a (new or reused) app button with the app's current state. */
function updateAppButton(b: HTMLElement, app: AppItem) {
  b.classList.add("app");
  b.classList.toggle("pinned", app.pinned);
  if (app.pinned) b.setAttribute("aria-keyshortcuts", "Alt+Shift+ArrowLeft Alt+Shift+ArrowRight"); // move it (reorder.ts)
  else b.removeAttribute("aria-keyshortcuts");
  b.dataset.id = app.id;
  // The app's badge (unread count / dot) from its first window that has one, like the Windows taskbar.
  // A badge the user cleared stays hidden until the app sets a different one (Windows lets no other program
  // remove it; issue #23).
  const own = app.windows.find((w) => w.badge);
  if (clearedBadges.has(app.id) && clearedBadges.get(app.id) !== own?.badge) clearedBadges.delete(app.id);
  const badged = clearedBadges.has(app.id) ? undefined : own;
  // Otherwise the notifications waiting in Windows' notification centre (or a Store app's badge), as a number.
  const note = badged ? "" : app.note;
  const noteText = note === "•" ? "new notifications" : note === "1" ? "1 notification" : `${note} notifications`;
  const tip = badged?.badge_tip ? ` (${badged.badge_tip})` : note ? ` (${noteText})` : "";
  // Progress (a download, a copy) from its first window that has one, like the Windows taskbar.
  const progress = app.windows.find((w) => w.progress)?.progress;
  const n = app.windows.length;
  b.title = (n === 1 ? app.windows[0].title : n > 1 ? `${app.name} · ${n} windows` : app.name) + tip;
  b.setAttribute("aria-label", app.name + (n > 1 ? `, ${n} windows` : "") + tip + (progress ? `, ${progressText(progress)}` : ""));
  b.classList.toggle("running", n > 0);
  // Several windows (minimized ones too): the running line splits in two, like a stack.
  b.classList.toggle("multi", n > 1);
  b.classList.toggle("active", app.windows.some((w) => w.active));
  // Asks for attention (FlashWindowEx) until the window is brought to front.
  // shortcut: switching notifications off takes effect on the next apps update, fine since those come often.
  const flashing = (settings?.show_notes ?? true) && app.windows.some((w) => w.flashing);
  // replay, not once: the badge's pop-in ending (animationend bubbles) would cut the pulses short.
  if (flashing && !b.classList.contains("flashing")) replay(b, "flash");
  b.classList.toggle("flashing", flashing);
  if (!flashing) b.classList.remove("flash");
  const img = b.querySelector<HTMLImageElement>("img.icon");
  if (app.icon && img?.src !== app.icon) {
    b.replaceChildren(Object.assign(document.createElement("img"), { className: "icon", src: app.icon, alt: "" }));
  } else if (!app.icon) {
    b.textContent = app.name.slice(0, 1).toUpperCase();
  }
  let badge = b.querySelector<HTMLImageElement>("img.badge");
  if (badged && !badge) {
    badge = b.appendChild(Object.assign(document.createElement("img"), { className: "badge", alt: "" }));
    once(badge, "pop-in");
  }
  if (badged && badge!.src !== badged.badge) badge!.src = badged.badge;
  if (!badged) badge?.remove();
  let count = b.querySelector<HTMLElement>(".notes");
  if (note && !count) {
    count = b.appendChild(Object.assign(document.createElement("span"), { className: "notes" }));
    count.setAttribute("aria-hidden", "true"); // said in the label
    once(count, "pop-in");
  }
  if (note && count!.textContent !== note) {
    count!.textContent = note;
    count!.classList.toggle("dot", note === "•"); // a Store glyph: "something new", no number
  }
  if (!note) count?.remove();
  // A thin bar under the icon in place of the running line; CSS colours it by state (data-state).
  let bar = b.querySelector<HTMLElement>(".progress");
  if (progress) {
    bar ??= b.appendChild(Object.assign(document.createElement("span"), { className: "progress" }));
    bar.dataset.state = progress.state;
    bar.style.setProperty("--p", String(progress.value));
  } else bar?.remove();
  b.classList.toggle("progressing", !!progress);
  b.onclick = () => clickApp(app, b);
}

function progressText(p: Progress): string {
  const pct = `${Math.round(p.value * 100)} %`;
  return { normal: pct, paused: `paused at ${pct}`, error: `error at ${pct}`, indeterminate: "busy" }[p.state];
}

/** No window: start it (icon bounces). One window: front / minimize. Several: cycle through them. */
function clickApp(app: AppItem, b: HTMLElement) {
  const wins = app.windows;
  if (!wins.length) {
    once(b, "launch");
    return invoke("launch", { id: app.id });
  }
  const i = wins.findIndex((w) => w.active);
  const next = wins.length === 1 ? wins[0] : wins[(i + 1) % wins.length];
  invoke("activate", { hwnd: next.hwnd });
}

function appMenu(app: AppItem): Item[] {
  const items: Item[] = app.windows.map((w) => ({ text: w.title, action: () => invoke("activate", { hwnd: w.hwnd }) }));
  if (items.length) items.push({ item: "Separator" });
  items.push({ text: app.windows.length ? "New window" : `Open ${app.name}`, action: () => invoke("launch", { id: app.id }) });
  if (app.windows.length) {
    const label = app.windows.length > 1 ? "Close all windows" : "Close window";
    items.push({ text: label, action: () => app.windows.forEach((w) => invoke("close_window", { hwnd: w.hwnd })) });
  }
  // Notifications waiting for the app (Claude, Codex, Discord, …): issue #23. Both the app's own badge and
  // the count from Windows' notification centre.
  const badge = app.windows.find((w) => w.badge)?.badge;
  if (app.note || badge) {
    items.push({
      text: "Clear notifications",
      action: () => {
        if (badge) clearedBadges.set(app.id, badge);
        invoke("clear_notes", { id: app.id });
        // The badge goes at once; the count when Rust sends the list again.
        const b = document.querySelector<HTMLElement>(`.app[data-id="${CSS.escape(app.id)}"]`);
        if (b) updateAppButton(b, app);
      },
    });
  }
  // Windows' own menu has these too (issue #26). Pinning lands in Pane only: Windows lets no program pin.
  items.push({ item: "Separator" });
  items.push(
    app.pinned
      ? { text: "Unpin from taskbar", action: () => invoke("unpin_app", { id: app.id }) }
      : { text: "Pin to taskbar", action: () => invoke("pin_app", { id: app.id }) },
  );
  return items;
}

/** Shows the "Update x.y.z" pill (pops in the first time). */
function showUpdate(version: string, notes: string) {
  const pill = $("update");
  pill.textContent = `Update ${version}`;
  pill.title = notes || `Install Pane ${version} and restart`;
  if (pill.hidden) {
    pill.hidden = false;
    once(pill, "pop-in");
  }
}
