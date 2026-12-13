import { describe, it, expect, vi, afterEach } from "vitest";
import {
  markSignatureImages,
  tagDeclaredSignatures,
  wrapSignature,
  SIG_IMG_CLASS,
  SIG_CANDIDATE_CLASS,
  SIG_ALPHA_CLASS,
  W2A_FILTER_SVG,
  SIG_SIZE_CHECK_JS,
} from "./signatureImages";
import { sanitizeHtml } from "./sanitize";

const LONG = "Lorem ipsum dolor sit amet consectetur. ".repeat(13); // ~520 chars

function classesOf(html: string, selector: string): string[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const el = doc.querySelector(selector);
  if (!el) throw new Error(`no element for ${selector}`);
  return Array.from(el.classList);
}

describe("markSignatureImages", () => {
  it("marks image inside .gmail_signature as signature", () => {
    const out = markSignatureImages(
      `<p>${LONG}</p><div class="gmail_signature"><img id="s" src="x.png"><p>${LONG}</p></div>`,
    );
    expect(classesOf(out, "#s")).toContain(SIG_IMG_CLASS);
  });

  it("image after a -- delimiter is a size-gated candidate, not a sure signature", () => {
    const out = markSignatureImages(`<p>${LONG}</p><p>--</p><img id="s" src="x.png"><p>${LONG}</p>`);
    expect(classesOf(out, "#s")).toContain(SIG_CANDIDATE_CLASS);
    expect(classesOf(out, "#s")).not.toContain(SIG_IMG_CLASS);
  });

  it("marks trailing image as candidate", () => {
    const out = markSignatureImages(`<p>${LONG}</p><p>Mario Rossi</p><img id="s" src="x.png">`);
    expect(classesOf(out, "#s")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("logo followed by short contact lines is a candidate", () => {
    const out = markSignatureImages(
      `<p>${LONG}</p><img id="s" src="x.png"><p>Mario Rossi<br>Tel 02 123</p>`,
    );
    expect(classesOf(out, "#s")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("image in the middle of long text is untouched", () => {
    const out = markSignatureImages(`<p>Ciao</p><img id="s" src="x.png"><p>${LONG}</p>`);
    const cls = classesOf(out, "#s");
    expect(cls).not.toContain(SIG_CANDIDATE_CLASS);
    expect(cls).not.toContain(SIG_IMG_CLASS);
  });

  it("signature of a quoted message mid-mail is marked", () => {
    const html =
      `<p>Risposta</p><p>Luca</p><img id="a" src="a.png">` +
      `<div class="q-quote"><p>${LONG}</p><img id="mid" src="m.png"><p>${LONG}</p><p>Anna</p><img id="b" src="b.png">` +
      `<blockquote><p>${LONG}</p></blockquote></div>`;
    const out = markSignatureImages(html);
    expect(classesOf(out, "#a")).toContain(SIG_CANDIDATE_CLASS);
    expect(classesOf(out, "#b")).toContain(SIG_CANDIDATE_CLASS);
    expect(classesOf(out, "#mid")).not.toContain(SIG_CANDIDATE_CLASS);
  });

  it("tagDeclaredSignatures survives sanitizeHtml", () => {
    const raw = `<p>${LONG}</p><div id="Signature"><img id="s" src="x.png"><p>${LONG}</p></div>`;
    const out = markSignatureImages(sanitizeHtml(tagDeclaredSignatures(raw)));
    // ids are stripped by the sanitizer: find the only image
    expect(classesOf(out, "img")).toContain(SIG_IMG_CLASS);
  });

  it("Outlook desktop _MailAutoSig anchor starts a signature (survives sanitizeHtml)", () => {
    const raw =
      `<p>Ciao</p><p><a name="_MailAutoSig">Mario Rossi</a></p><img src="x.png">` +
      `<p>${LONG}</p>`;
    const out = markSignatureImages(sanitizeHtml(tagDeclaredSignatures(raw)));
    expect(classesOf(out, "img")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("handles deeply nested quote chains", () => {
    let html = `<p>Fine</p><img id="deep" src="d.png">`;
    for (let i = 0; i < 400; i++) html = `<blockquote><p>${i} ${LONG}</p>${html}</blockquote>`;
    const out = markSignatureImages(`<p>Top</p><img id="top" src="t.png">${html}`);
    expect(classesOf(out, "#deep")).toContain(SIG_CANDIDATE_CLASS);
    expect(classesOf(out, "#top")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("logo next to contact details is a candidate even with a long disclaimer after it", () => {
    const disclaimer = "Ai sensi della legge 196/2003 si precisa che le informazioni sono riservate. ".repeat(30);
    const out = markSignatureImages(
      `<p>Ok</p><table><tr><td><p><b>Mario Rossi</b><br><i>Business Development Manager</i></p>` +
        `<p>Mob.&nbsp;+39 349 450 3449</p></td></tr>` +
        `<tr><td><p><img id="s" width="393" height="78" src="cid:logo"></p>` +
        `<p>TM.E. S.p.A - Via del Molo 1/B - 19126 La Spezia</p><p>${disclaimer}</p></td></tr></table>`,
    );
    expect(classesOf(out, "#s")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("image near an e-mail address or www. link is a candidate", () => {
    const email = markSignatureImages(`<p>${LONG}</p><p>Scrivimi a anna@studio.it</p><img id="s" src="x.png"><p>${LONG}</p>`);
    expect(classesOf(email, "#s")).toContain(SIG_CANDIDATE_CLASS);
    const web = markSignatureImages(`<p>${LONG}</p><img id="s" src="x.png"><p>www.studio.it</p><p>${LONG}</p>`);
    expect(classesOf(web, "#s")).toContain(SIG_CANDIDATE_CLASS);
  });

  it("a plain number in the text is not contact info", () => {
    const out = markSignatureImages(`<p>${LONG}</p><p>Ordine 2026 pagina 12</p><img id="s" src="x.png"><p>${LONG}</p>`);
    expect(classesOf(out, "#s")).not.toContain(SIG_CANDIDATE_CLASS);
  });

  it("returns input unchanged when there are no images", () => {
    const html = `<p>${LONG}</p>`;
    expect(markSignatureImages(html)).toBe(html);
  });

  it("tagDeclaredSignatures returns input unchanged without a signature id", () => {
    const html = `<div id="main"><img src="x.png"></div>`;
    expect(tagDeclaredSignatures(html)).toBe(html);
  });
});

describe("wrapSignature", () => {
  it("wrapSignature adds the melo-signature class and keeps the margin", () => {
    const out = wrapSignature('<img src="x.png">');
    expect(out).toContain('class="melo-signature"');
    expect(out).toContain("margin-top:16px");
    expect(classesOf(markSignatureImages(`<p>${LONG}</p>${out}<p>${LONG}</p>`), "img")).toContain(SIG_IMG_CLASS);
  });
});

describe("W2A_FILTER_SVG", () => {
  it("carries the agreed matrix (k = 1, c = 0)", () => {
    expect(W2A_FILTER_SVG).toContain('id="melo-w2a"');
    expect(W2A_FILTER_SVG).toContain('values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  -1 -1 -1 0 3"');
    expect(W2A_FILTER_SVG).toContain('operator="in"');
  });
});

describe("SIG_SIZE_CHECK_JS", () => {
  function fakeImg(attrs: string, natural: { w: number; h: number }, complete: boolean): HTMLImageElement {
    document.body.innerHTML = `<img class="${SIG_CANDIDATE_CLASS}" ${attrs} src="x.png">`;
    const img = document.body.querySelector("img") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, get: () => natural.w });
    Object.defineProperty(img, "naturalHeight", { configurable: true, get: () => natural.h });
    Object.defineProperty(img, "complete", { configurable: true, get: () => complete });
    return img;
  }
  const run = () => new Function(SIG_SIZE_CHECK_JS)();

  it("promotes a small loaded image", () => {
    const img = fakeImg("", { w: 200, h: 60 }, true);
    run();
    expect(img.classList).toContain(SIG_IMG_CLASS);
  });

  it("promotes a 600×300 signature logo (the size of real saved signatures)", () => {
    const img = fakeImg("", { w: 600, h: 300 }, true);
    run();
    expect(img.classList).toContain(SIG_IMG_CLASS);
  });

  it("does not promote an image just over 600×300", () => {
    const img = fakeImg("", { w: 601, h: 300 }, true);
    run();
    expect(img.classList).not.toContain(SIG_IMG_CLASS);
  });

  it("does not promote a large image", () => {
    const img = fakeImg("", { w: 1200, h: 800 }, true);
    run();
    expect(img.classList).not.toContain(SIG_IMG_CLASS);
  });

  it("promotes a retina logo scaled down with width/height attributes", () => {
    const img = fakeImg('width="200" height="60"', { w: 600, h: 180 }, true);
    run();
    expect(img.classList).toContain(SIG_IMG_CLASS);
  });

  it("promotes a retina logo scaled down with an inline px width", () => {
    const img = fakeImg('style="width:200px"', { w: 600, h: 180 }, true);
    run();
    expect(img.classList).toContain(SIG_IMG_CLASS);
  });

  it("ignores percentage widths", () => {
    const img = fakeImg('width="50%"', { w: 1200, h: 800 }, true);
    run();
    expect(img.classList).not.toContain(SIG_IMG_CLASS);
  });

  it("promotes on load when complete was true but the size was not known yet", () => {
    const natural = { w: 0, h: 0 };
    const img = fakeImg("", natural, true);
    run();
    expect(img.classList).not.toContain(SIG_IMG_CLASS);
    natural.w = 200;
    natural.h = 60;
    img.dispatchEvent(new Event("load"));
    expect(img.classList).toContain(SIG_IMG_CLASS);
  });
});

describe("SIG_SIZE_CHECK_JS — already transparent background", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Fake 2D canvas whose pixels are produced by `alphaAt(x, y, w, h)`. */
  function mockCanvas(alphaAt: (x: number, y: number, w: number, h: number) => number) {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      const w = this.width;
      const h = this.height;
      return {
        drawImage: () => {},
        getImageData: () => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) data[(y * w + x) * 4 + 3] = alphaAt(x, y, w, h);
          return { data };
        },
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
  }

  function img(cls: string, natural = { w: 600, h: 300 }): HTMLImageElement {
    document.body.innerHTML = `<img class="${cls}" src="x.png">`;
    const el = document.body.querySelector("img") as HTMLImageElement;
    Object.defineProperty(el, "naturalWidth", { configurable: true, get: () => natural.w });
    Object.defineProperty(el, "naturalHeight", { configurable: true, get: () => natural.h });
    Object.defineProperty(el, "complete", { configurable: true, get: () => true });
    return el;
  }
  const run = () => new Function(SIG_SIZE_CHECK_JS)();

  it("marks a transparent-background logo (declared signature) so the filter skips it", () => {
    // Transparent border, opaque content in the middle (white-filled lettering).
    mockCanvas((x, y, w, h) => (x > 5 && y > 5 && x < w - 6 && y < h - 6 ? 255 : 0));
    const el = img(SIG_IMG_CLASS);
    run();
    expect(el.classList).toContain(SIG_ALPHA_CLASS);
  });

  it("marks a transparent-background candidate and still promotes it", () => {
    mockCanvas(() => 0);
    const el = img(SIG_CANDIDATE_CLASS);
    run();
    expect(el.classList).toContain(SIG_IMG_CLASS);
    expect(el.classList).toContain(SIG_ALPHA_CLASS);
  });

  it("leaves an opaque white-background logo to the filter", () => {
    mockCanvas(() => 255);
    const el = img(SIG_IMG_CLASS);
    run();
    expect(el.classList).not.toContain(SIG_ALPHA_CLASS);
  });

  it("a logo with a few transparent border pixels is not transparent", () => {
    mockCanvas((x, y) => (x < 10 && y === 0 ? 0 : 255));
    const el = img(SIG_IMG_CLASS);
    run();
    expect(el.classList).not.toContain(SIG_ALPHA_CLASS);
  });

  it("keeps the filter when the pixels cannot be read (cross-origin taint)", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      drawImage: () => {},
      getImageData: () => {
        throw new DOMException("tainted", "SecurityError");
      },
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
    const el = img(SIG_IMG_CLASS);
    run();
    expect(el.classList).toContain(SIG_IMG_CLASS);
    expect(el.classList).not.toContain(SIG_ALPHA_CLASS);
  });
});
