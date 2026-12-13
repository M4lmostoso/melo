/**
 * Reads a signature image's pixels in the PARENT window to tell whether its
 * background is already transparent (see SIG_ALPHA_CLASS in signatureImages.ts:
 * the sandboxed message iframe cannot do it, every image taints its canvas there).
 *
 * Only local sources are read: data: URIs and convertFileSrc asset URLs (the asset
 * protocol answers with the window's origin in Access-Control-Allow-Origin). A
 * remote image is never fetched from here — a second request is a tracking hit —
 * and keeps the filter.
 */
import { hasTransparentBorder } from "./signatureImages";

/** Longest side the image is scaled down to before reading the border. */
const SAMPLE_MAX = 200;
const CACHE_MAX = 200;

const resolved = new Map<string, boolean>();
const pending = new Map<string, Promise<boolean>>();

export function isLocalImageSrc(src: string): boolean {
  return /^data:image\//i.test(src) || /^asset:/i.test(src) || /^https?:\/\/asset\.localhost\//i.test(src);
}

/** Cached answer, false while unknown. */
export function isKnownTransparent(src: string): boolean {
  return resolved.get(src) === true;
}

function remember(src: string, value: boolean) {
  if (resolved.size >= CACHE_MAX) {
    const oldest = resolved.keys().next().value;
    if (oldest !== undefined) resolved.delete(oldest);
  }
  resolved.set(src, value);
}

function readBorder(img: HTMLImageElement): boolean {
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  if (!(nw > 0 && nh > 0)) return false;
  const s = Math.min(1, SAMPLE_MAX / Math.max(nw, nh));
  const w = Math.max(1, Math.round(nw * s));
  const h = Math.max(1, Math.round(nh * s));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(img, 0, 0, w, h);
  return hasTransparentBorder(ctx.getImageData(0, 0, w, h).data, w, h);
}

/** True when the image's background is already transparent. Never throws. */
export function detectTransparentBackground(src: string): Promise<boolean> {
  if (!isLocalImageSrc(src)) return Promise.resolve(false);
  const known = resolved.get(src);
  if (known !== undefined) return Promise.resolve(known);
  const inFlight = pending.get(src);
  if (inFlight) return inFlight;

  const p = new Promise<boolean>((resolve) => {
    const img = new Image();
    if (!/^data:/i.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        resolve(readBorder(img));
      } catch {
        resolve(false); // tainted canvas: keep the filter
      }
    };
    img.onerror = () => resolve(false);
    img.src = src;
  }).then((value) => {
    pending.delete(src);
    remember(src, value);
    return value;
  });
  pending.set(src, p);
  return p;
}

/** Test hook. */
export function _resetSignatureAlphaCache() {
  resolved.clear();
  pending.clear();
}
