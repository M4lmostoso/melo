/** Largest picture accepted before decoding (a phone photo is ~5 MB). */
export const MAX_AVATAR_SOURCE_BYTES = 20 * 1024 * 1024;

/**
 * Turn a user-picked image into a small square data: URL: centre crop, scaled to
 * `size` px, JPEG. Stored as-is in accounts.avatar_url — a few KB, no file to
 * keep next to the database, and the CSP already allows data: images.
 */
export async function imageFileToAvatarDataUrl(file: Blob, size = 128): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("not an image");
  if (file.size > MAX_AVATAR_SOURCE_BYTES) throw new Error("image too large");

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("cannot decode image"));
      el.src = url;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error("cannot decode image");
    const side = Math.min(w, h);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    // JPEG has no alpha: paint white under transparent PNGs instead of black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}
