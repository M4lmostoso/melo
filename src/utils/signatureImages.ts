/**
 * Signature images: "white → transparent" in dark theme (display only).
 *
 * In dark mode the EmailRenderer inverts the whole message and re-inverts images,
 * so a signature logo on a white background stays a white rectangle. With the
 * `signature_white_transparent` setting on, signature images get an SVG filter
 * that turns white into alpha: alpha = clamp(3 − R − G − B), original alpha kept.
 *
 * Which images count as "signature" is decided per MESSAGE, not per mail: a reply
 * carries the quoted messages, each with its own signature in the middle of the
 * mail. The body is split into segments (the sender's own text, every quoted or
 * forwarded message, nested included) and in each segment an image is:
 *   - a signature (SIG_IMG_CLASS) when it sits in a declared signature container
 *     (.gmail_signature, .moz-signature, Outlook id="Signature…", .melo-signature);
 *   - a candidate (SIG_CANDIDATE_CLASS) when it follows a "--" delimiter line or an
 *     Outlook desktop signature start (<a name="_MailAutoSig">), when at most
 *     TRAILING_TEXT_MAX characters of visible text follow it in its segment, or when
 *     contact details (phone, e-mail, www.) sit within CONTACT_WINDOW characters
 *     of it — company signatures end with an address and a long disclaimer. The
 *     iframe promotes a candidate to signature only if it is small
 *     (SIG_SIZE_CHECK_JS), so a large screenshot at the end of a short mail is
 *     left alone.
 */
import { sanitizeHtml } from "./sanitize";

export const W2A_FILTER_ID = "melo-w2a";
export const SIG_IMG_CLASS = "melo-sig-img";
export const SIG_CANDIDATE_CLASS = "melo-sig-cand";
/**
 * Signature images whose background is ALREADY transparent: the filter is skipped
 * for them. It would only damage them — a transparent logo with white-filled
 * lettering (the user's Opus GESTIO logo) lost the white fill of its letters.
 *
 * The check cannot run inside the message iframe: it is sandboxed with a null
 * origin, so every image (data: and asset:// included) taints its canvas. The
 * parent reads the pixels (`signatureAlpha.ts`; the asset protocol answers with
 * the window's origin in Access-Control-Allow-Origin), then marks the images in
 * the markup when already known, or in the live iframe via postMessage
 * (SIG_ALPHA_LISTENER_JS) by their SIG_INDEX_ATTR.
 */
export const SIG_ALPHA_CLASS = "melo-sig-alpha";
export const SIG_INDEX_ATTR = "data-melo-sig";

/** More than half of the border pixels with alpha < 16 = transparent background. */
export function hasTransparentBorder(data: ArrayLike<number>, w: number, h: number): boolean {
  if (w <= 0 || h <= 0) return false;
  let n = 0;
  let t = 0;
  const at = (x: number, y: number) => {
    n++;
    if ((data[(y * w + x) * 4 + 3] ?? 255) < 16) t++;
  };
  for (let x = 0; x < w; x++) {
    at(x, 0);
    if (h > 1) at(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    at(0, y);
    if (w > 1) at(w - 1, y);
  }
  return t * 2 > n;
}

/**
 * Gives every signature image (sure or candidate) an index attribute and returns
 * their final src, in index order. `isTransparent(src)` → true marks the image
 * SIG_ALPHA_CLASS right away (result already cached), so a re-opened mail does
 * not flash the filter.
 */
export function indexSignatureImages(
  html: string,
  isTransparent: (src: string) => boolean,
): { html: string; srcs: string[] } {
  if (!html.includes(SIG_IMG_CLASS) && !html.includes(SIG_CANDIDATE_CLASS)) return { html, srcs: [] };
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const imgs = doc.body.querySelectorAll(`img.${SIG_IMG_CLASS}, img.${SIG_CANDIDATE_CLASS}`);
  if (imgs.length === 0) return { html, srcs: [] };
  const srcs: string[] = [];
  imgs.forEach((img, i) => {
    const src = img.getAttribute("src") ?? "";
    img.setAttribute(SIG_INDEX_ATTR, String(i));
    if (src && isTransparent(src)) img.classList.add(SIG_ALPHA_CLASS);
    srcs.push(src);
  });
  return { html: doc.body.innerHTML, srcs };
}

/** Every image src in `html`, document order (duplicates kept). */
export function listImageSrcs(html: string): string[] {
  if (!html.includes("<img")) return [];
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  return Array.from(doc.body.querySelectorAll("img"), (img) => img.getAttribute("src") ?? "");
}

/**
 * Marks SIG_ALPHA_CLASS on every image whose src `isTransparent` accepts. Used by
 * the composer's signature preview, which is not sandboxed: the parent window
 * renders it, so the cached detection result applies directly.
 */
export function markTransparentImages(html: string, isTransparent: (src: string) => boolean): string {
  if (!html.includes("<img")) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  let changed = false;
  doc.body.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") ?? "";
    if (src && isTransparent(src)) {
      img.classList.add(SIG_ALPHA_CLASS);
      changed = true;
    }
  });
  return changed ? doc.body.innerHTML : html;
}

/** Inside the iframe (needs its NONCE): marks the images the parent found transparent. */
export const SIG_ALPHA_LISTENER_JS =
  `window.addEventListener('message',function(e){var m=e.data;` +
  `if(!m||m.type!=='sigAlpha'||m.nonce!==NONCE||!Array.isArray(m.idx))return;` +
  `m.idx.forEach(function(n){if(typeof n!=='number')return;` +
  `var el=document.querySelector('img[${SIG_INDEX_ATTR}="'+n+'"]');if(el)el.classList.add('${SIG_ALPHA_CLASS}')})});`;
/** Added before sanitisation: DOMPurify drops `id`, so Outlook's id="Signature…" would be lost. */
export const SIG_DECLARED_CLASS = "melo-sig-declared";
/** Wrapper Melo puts around the signatures it inserts. */
export const MELO_SIGNATURE_CLASS = "melo-signature";

export const SIG_MAX_WIDTH = 600;
export const SIG_MAX_HEIGHT = 300;
const TRAILING_TEXT_MAX = 300;
/** How far (in characters of visible text) contact details may sit from a signature logo. */
const CONTACT_WINDOW = 300;
/**
 * Contact details: a phone with a label or an international prefix, an e-mail
 * address, a www. link. A bare number ("Ordine 2026") is not one.
 */
const CONTACT_RE =
  /(?:^|[^\w])(?:tel|mob|cell|cellulare|phone|telefono|fax|[mt])\.?\s*:?\s*\+?\d[\d\s().\-/]{5,}\d|(?:\+|\b00)\d{2}[\d\s().\-/]{6,}\d|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\bwww\.[\w-]+\./i;

export const W2A_FILTER_SVG =
  `<svg width="0" height="0" style="position:absolute;width:0;height:0" aria-hidden="true">` +
  `<filter id="${W2A_FILTER_ID}" color-interpolation-filters="sRGB">` +
  `<feColorMatrix type="matrix" result="mask" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  -1 -1 -1 0 3" />` +
  `<feComposite in="mask" in2="SourceGraphic" operator="in" />` +
  `</filter></svg>`;

/**
 * Runs inside the message iframe: promotes small candidates to signature images.
 * Size = the DECLARED size (width/height attribute or inline px style) when present —
 * retina logos ship at 2–3× and are scaled down that way — else the natural size.
 * Never the rendered size: a narrow pane shrinks a screenshot below the threshold.
 * The load listener is always attached: a lazy image can report complete=true
 * before its size is known.

 */
export const SIG_SIZE_CHECK_JS =
  `(function(){` +
  `function px(v){v=(v||'').trim();return /^\\d+(\\.\\d+)?(px)?$/i.test(v)?parseFloat(v):0}` +
  `function chk(i){var nw=i.naturalWidth,nh=i.naturalHeight;if(!(nw>0&&nh>0))return;` +
  `var w=px(i.getAttribute('width'))||px(i.style.width),h=px(i.getAttribute('height'))||px(i.style.height);` +
  `if(w>0&&!(h>0))h=w*nh/nw;if(h>0&&!(w>0))w=h*nw/nh;if(!(w>0)){w=nw;h=nh}` +
  `w=Math.min(w,nw);h=Math.min(h,nh);` +
  `if(w<=${SIG_MAX_WIDTH}&&h<=${SIG_MAX_HEIGHT})i.classList.add('${SIG_IMG_CLASS}')}` +
  `document.querySelectorAll('img.${SIG_CANDIDATE_CLASS}').forEach(function(i){i.addEventListener('load',function(){chk(i)});if(i.complete)chk(i)})` +
  `})();`;

const SEGMENT_CLASSES = ["q-quote", "fw-blk", "fw-body", "gmail_quote"];
const DECLARED_CLASSES = ["gmail_signature", "moz-signature", MELO_SIGNATURE_CLASS, SIG_DECLARED_CLASS];
/** Outlook desktop marks where its signature starts with <a name="_MailAutoSig">. */
export const SIG_START_CLASS = "melo-sig-start";
const DECLARED_RAW_RE = /\bid\s*=\s*["']?[^"'\s>]*signature|_MailAutoSig/i;

/** Wraps a signature for the outgoing HTML; the class lets Melo recognise it later. */
export function wrapSignature(signatureHtml: string): string {
  return `<div class="${MELO_SIGNATURE_CLASS}" style="margin-top:16px">${sanitizeHtml(signatureHtml)}</div>`;
}

/**
 * Must run on the RAW html: sanitizeHtml strips `id` and `name`, so Outlook's markers
 * (id="Signature…" on web, <a name="_MailAutoSig"> on desktop) become classes first.
 */
export function tagDeclaredSignatures(rawHtml: string): string {
  if (!DECLARED_RAW_RE.test(rawHtml)) return rawHtml;
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const containers = doc.querySelectorAll('[id*="signature" i]');
  const starts = doc.querySelectorAll('a[name="_MailAutoSig" i]');
  if (containers.length === 0 && starts.length === 0) return rawHtml;
  containers.forEach((el) => el.classList.add(SIG_DECLARED_CLASS));
  starts.forEach((el) => el.classList.add(SIG_START_CLASS));
  return doc.body.innerHTML;
}

type Item = { kind: "text"; text: string } | { kind: "start" } | { kind: "img"; el: HTMLImageElement };

/** Visible text within CONTACT_WINDOW characters before or after items[i]. */
function nearbyText(items: Item[], i: number): string {
  let before = "";
  for (let j = i - 1; j >= 0 && before.length < CONTACT_WINDOW; j--) {
    const it = items[j];
    if (it?.kind === "text") before = `${it.text} ${before}`;
  }
  let after = "";
  for (let j = i + 1; j < items.length && after.length < CONTACT_WINDOW; j++) {
    const it = items[j];
    if (it?.kind === "text") after = `${after} ${it.text}`;
  }
  return `${before.slice(-CONTACT_WINDOW)} | ${after.slice(0, CONTACT_WINDOW)}`;
}

const hasAny = (el: Element, classes: string[]) => classes.some((c) => el.classList.contains(c));

/** Runs on the transformed (sanitised, quote-boxed) html. Linear in the size of the DOM. */
export function markSignatureImages(html: string): string {
  if (!/<img\b/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const body = doc.body;

  // One ordered list of text runs, signature starts and images per segment
  // (nested segments excluded). Iterative walk: quote chains can nest deeply.
  const segments = new Map<Element, Item[]>([[body, []]]);
  let changed = false;
  type Frame = { node: Node; seg: Element; skipText: boolean; declared: boolean };
  const stack: Frame[] = [];
  const pushChildren = (f: Frame) => {
    for (let c = f.node.lastChild; c; c = c.previousSibling) stack.push({ ...f, node: c });
  };
  pushChildren({ node: body, seg: body, skipText: false, declared: false });

  while (stack.length > 0) {
    const f = stack.pop()!;
    const node = f.node;
    if (node.nodeType === 3) {
      if (f.skipText) continue; // quote toggle labels
      const text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      segments.get(f.seg)!.push(text === "--" ? { kind: "start" } : { kind: "text", text });
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    if (el.tagName === "IMG") {
      if (f.declared) {
        el.classList.add(SIG_IMG_CLASS);
        changed = true;
      } else {
        segments.get(f.seg)!.push({ kind: "img", el: el as HTMLImageElement });
      }
      continue;
    }
    let seg = f.seg;
    if (el.tagName === "BLOCKQUOTE" || hasAny(el, SEGMENT_CLASSES)) {
      seg = el;
      segments.set(el, []);
    }
    if (el.classList.contains(SIG_START_CLASS)) segments.get(seg)!.push({ kind: "start" });
    pushChildren({
      node: el,
      seg,
      skipText: f.skipText || el.tagName === "BUTTON",
      declared: f.declared || hasAny(el, DECLARED_CLASSES),
    });
  }

  for (const items of segments.values()) {
    // After a "--" line or an Outlook signature start: weaker than a declared
    // container, so size-gated like trailing images.
    let afterStart = false;
    for (const it of items) {
      if (it.kind === "start") afterStart = true;
      else if (it.kind === "img" && afterStart) {
        it.el.classList.add(SIG_CANDIDATE_CLASS);
        changed = true;
      }
    }
    let trailing = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it) continue;
      if (it.kind === "text") {
        trailing += it.text.length;
        if (trailing > TRAILING_TEXT_MAX) break;
      } else if (it.kind === "img") {
        it.el.classList.add(SIG_CANDIDATE_CLASS);
        changed = true;
      }
    }
    // Next to the contact details: catches company signatures whose logo is
    // followed by an address block and a long legal disclaimer.
    items.forEach((it, i) => {
      if (it.kind !== "img" || it.el.classList.contains(SIG_CANDIDATE_CLASS)) return;
      if (CONTACT_RE.test(nearbyText(items, i))) {
        it.el.classList.add(SIG_CANDIDATE_CLASS);
        changed = true;
      }
    });
  }

  return changed ? body.innerHTML : html;
}
