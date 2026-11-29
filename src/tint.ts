// Adaptive colour: the glass takes the colours of the apps just above the bar, left to right.
// The backend sends 16 colours (one per band, null where no app touches the bar: plain glass there) when they
// change; null turns the tint off.

type Rgb = [number, number, number];

const BANDS = 16;
/** Bands brighter than this get dark text (a white document, light mode). */
const LIGHT = 0.68;
let on = false;
let last: (Rgb | null)[] = [];

/** Relative luminance 0..1 (sRGB, close enough for choosing the text colour). */
const luminance = ([r, g, b]: Rgb) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
/** Glass parts count as dark (the text there stays white). */
const bright = (cs: (Rgb | null)[]) => cs.reduce((s, c) => s + (c ? luminance(c) : 0.1), 0) / Math.max(1, cs.length);

/** The bar's widgets, each choosing its own text colour. */
const widgets = () => document.querySelectorAll<HTMLElement>(".left > *, .center > *, .right > *");

/** Each widget takes dark text when the bands under it are light. Per widget, not for the whole bar: a white
 *  document under the clock while the left half is dark left the clock white on white (ideas.md, 2026-11-29). */
function shade() {
  const w = document.body.clientWidth || 1;
  for (const el of widgets()) {
    const r = el.getBoundingClientRect();
    // Band i sits at i/15 of the width (the gradient in style.css).
    const band = (x: number) => Math.min(BANDS - 1, Math.max(0, Math.round((x / w) * (BANDS - 1))));
    el.classList.toggle("light", on && r.width > 0 && bright(last.slice(band(r.left), band(r.right) + 1)) > LIGHT);
  }
}

// Widgets grow, shrink and move (apps open, tray icons come and go): choose again then.
let watching = false;
function watch() {
  if (watching) return;
  watching = true;
  const ro = new ResizeObserver(() => on && shade());
  widgets().forEach((el) => ro.observe(el));
}

export function applyTint(colors: (Rgb | null)[] | null) {
  const style = document.body.style;
  if (!colors?.length) {
    if (!on) return;
    on = false;
    document.body.classList.remove("tinted", "light-bar");
    shade();
    return;
  }
  on = true;
  last = colors;
  // The bands are registered colours (style.css), so they glide from one app's colour to the next.
  for (let i = 0; i < BANDS; i++) {
    const c = colors[Math.min(i, colors.length - 1)];
    style.setProperty(`--t${i}`, c ? `rgb(${c[0]} ${c[1]} ${c[2]})` : "transparent");
  }
  document.body.classList.add("tinted");
  // The floor's outline: dark on a mostly light bar.
  document.body.classList.toggle("light-bar", bright(colors) > LIGHT);
  watch();
  shade();
}

/** True when an icon is white (or grey) only: tray icons drawn for a dark taskbar, which vanish on a light bar.
 *  style.css darkens them there. */
export function isMono(img: HTMLImageElement): boolean {
  const n = 16;
  const c = document.createElement("canvas");
  c.width = c.height = n;
  const ctx = c.getContext("2d");
  if (!ctx) return false;
  try {
    ctx.drawImage(img, 0, 0, n, n);
    const px = ctx.getImageData(0, 0, n, n).data;
    let seen = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 40) continue;
      const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 24 || r < 150) return false; // coloured or dark: leave it
      seen++;
    }
    return seen > 0;
  } catch {
    return false; // a tainted canvas: leave the icon as it is
  }
}
