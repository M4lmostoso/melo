import { describe, it, expect } from "vitest";
import {
  markSignatureImages,
  tagDeclaredSignatures,
  wrapSignature,
  SIG_IMG_CLASS,
  SIG_CANDIDATE_CLASS,
  SIG_ALPHA_CLASS,
  SIG_ALPHA_LISTENER_JS,
  SIG_INDEX_ATTR,
  hasTransparentBorder,
  indexSignatureImages,
  listImageSrcs,
  markTransparentImages,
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

describe("hasTransparentBorder", () => {
  function pixels(w: number, h: number, alphaAt: (x: number, y: number) => number): Uint8ClampedArray {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[(y * w + x) * 4 + 3] = alphaAt(x, y);
    return d;
  }

  it("transparent border, opaque lettering inside → transparent (the Opus GESTIO logo)", () => {
    const d = pixels(200, 100, (x, y) => (x > 5 && y > 5 && x < 194 && y < 94 ? 255 : 0));
    expect(hasTransparentBorder(d, 200, 100)).toBe(true);
  });

  it("opaque white background → not transparent", () => {
    expect(hasTransparentBorder(pixels(200, 100, () => 255), 200, 100)).toBe(false);
  });

  it("a few transparent border pixels are not enough", () => {
    const d = pixels(200, 100, (x, y) => (x < 10 && y === 0 ? 0 : 255));
    expect(hasTransparentBorder(d, 200, 100)).toBe(false);
  });

  it("empty image → false", () => {
    expect(hasTransparentBorder(new Uint8ClampedArray(0), 0, 0)).toBe(false);
  });
});

describe("indexSignatureImages", () => {
  const html =
    `<p>Ciao</p><img src="data:image/png;base64,AAA" class="${SIG_IMG_CLASS}">` +
    `<img src="asset://localhost/b.png" class="${SIG_CANDIDATE_CLASS}"><img src="photo.jpg">`;

  it("indexes sure and candidate signature images and returns their srcs", () => {
    const { html: out, srcs } = indexSignatureImages(html, () => false);
    expect(srcs).toEqual(["data:image/png;base64,AAA", "asset://localhost/b.png"]);
    const doc = new DOMParser().parseFromString(`<body>${out}</body>`, "text/html");
    const imgs = doc.querySelectorAll("img");
    expect(imgs[0]?.getAttribute(SIG_INDEX_ATTR)).toBe("0");
    expect(imgs[1]?.getAttribute(SIG_INDEX_ATTR)).toBe("1");
    expect(imgs[2]?.hasAttribute(SIG_INDEX_ATTR)).toBe(false);
    expect(out).not.toContain(SIG_ALPHA_CLASS);
  });

  it("marks images already known to be transparent", () => {
    const { html: out } = indexSignatureImages(html, (src) => src.startsWith("asset:"));
    expect(classesOf(out, `img[${SIG_INDEX_ATTR}="1"]`)).toContain(SIG_ALPHA_CLASS);
    expect(classesOf(out, `img[${SIG_INDEX_ATTR}="0"]`)).not.toContain(SIG_ALPHA_CLASS);
  });

  it("returns the input untouched without signature images", () => {
    const plain = `<p>x</p><img src="a.png">`;
    expect(indexSignatureImages(plain, () => true)).toEqual({ html: plain, srcs: [] });
  });
});

describe("SIG_ALPHA_LISTENER_JS", () => {
  it("marks the indexed images when the parent posts its nonce", async () => {
    document.body.innerHTML = `<img ${SIG_INDEX_ATTR}="0"><img ${SIG_INDEX_ATTR}="1">`;
    new Function("NONCE", SIG_ALPHA_LISTENER_JS)("n1");
    window.dispatchEvent(new MessageEvent("message", { data: { type: "sigAlpha", nonce: "bad", idx: [0] } }));
    window.dispatchEvent(new MessageEvent("message", { data: { type: "sigAlpha", nonce: "n1", idx: [1, "0"] } }));
    const imgs = document.querySelectorAll("img");
    expect(imgs[0]?.classList).not.toContain(SIG_ALPHA_CLASS);
    expect(imgs[1]?.classList).toContain(SIG_ALPHA_CLASS);
  });
});

describe("markTransparentImages / listImageSrcs", () => {
  const html = '<p>Mario</p><img src="data:image/png;base64,AAA"><img src="data:image/png;base64,BBB">';

  it("lists every image src in order", () => {
    expect(listImageSrcs(html)).toEqual(["data:image/png;base64,AAA", "data:image/png;base64,BBB"]);
    expect(listImageSrcs("<p>no images</p>")).toEqual([]);
  });

  it("marks only the images the predicate accepts", () => {
    const out = markTransparentImages(html, (src) => src.endsWith("AAA"));
    const doc = new DOMParser().parseFromString(out, "text/html");
    const imgs = doc.querySelectorAll("img");
    expect(imgs[0].classList.contains(SIG_ALPHA_CLASS)).toBe(true);
    expect(imgs[1].classList.contains(SIG_ALPHA_CLASS)).toBe(false);
  });

  it("returns the html untouched when nothing matches", () => {
    expect(markTransparentImages(html, () => false)).toBe(html);
  });
});
