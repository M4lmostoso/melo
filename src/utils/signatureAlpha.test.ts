import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  _resetSignatureAlphaCache,
  detectTransparentBackground,
  isKnownTransparent,
  isLocalImageSrc,
} from "./signatureAlpha";

describe("signatureAlpha", () => {
  beforeEach(() => {
    _resetSignatureAlphaCache();
    vi.restoreAllMocks();
  });

  it("only data: and asset URLs count as local", () => {
    expect(isLocalImageSrc("data:image/png;base64,AAA")).toBe(true);
    expect(isLocalImageSrc("asset://localhost/%2Fx.png")).toBe(true);
    expect(isLocalImageSrc("http://asset.localhost/%2Fx.png")).toBe(true);
    expect(isLocalImageSrc("https://example.com/logo.png")).toBe(false);
    expect(isLocalImageSrc("data:text/html,<b>")).toBe(false);
  });

  it("never loads a remote image (tracking): answers false at once", async () => {
    const spy = vi.spyOn(window, "Image");
    await expect(detectTransparentBackground("https://example.com/logo.png")).resolves.toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("an image that fails to load keeps the filter", async () => {
    vi.spyOn(window, "Image").mockImplementation(function () {
      const img = {} as HTMLImageElement & { onerror: () => void };
      Object.defineProperty(img, "src", { set: () => setTimeout(() => img.onerror(), 0) });
      return img;
    } as unknown as typeof Image);
    await expect(detectTransparentBackground("data:image/png;base64,AAA")).resolves.toBe(false);
    expect(isKnownTransparent("data:image/png;base64,AAA")).toBe(false);
  });

  it("reads the border and caches a transparent answer", async () => {
    vi.spyOn(window, "Image").mockImplementation(function () {
      const img = { naturalWidth: 20, naturalHeight: 10 } as HTMLImageElement & { onload: () => void };
      Object.defineProperty(img, "src", { set: () => setTimeout(() => img.onload(), 0) });
      return img;
    } as unknown as typeof Image);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      drawImage: () => {},
      getImageData: () => ({ data: new Uint8ClampedArray(20 * 10 * 4) }), // all alpha 0
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
    await expect(detectTransparentBackground("data:image/png;base64,BBB")).resolves.toBe(true);
    expect(isKnownTransparent("data:image/png;base64,BBB")).toBe(true);
  });
});
