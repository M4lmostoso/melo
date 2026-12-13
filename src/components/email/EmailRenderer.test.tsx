import { render } from "@testing-library/react";
import { EmailRenderer } from "./EmailRenderer";

// Mock dependencies
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("@/utils/sanitize", () => ({
  sanitizeHtml: (html: string) => html,
  escapeHtml: (text: string) => text,
}));

vi.mock("@/services/db/imageAllowlist", () => ({
  addToAllowlist: vi.fn(),
}));

const uiState: { theme: string; signatureWhiteTransparent: boolean } = {
  theme: "light",
  signatureWhiteTransparent: false,
};
vi.mock("@/stores/uiStore", () => ({
  useUIStore: (selector: (s: typeof uiState) => unknown) => selector(uiState),
}));

// Mock ResizeObserver for jsdom
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

describe("EmailRenderer", () => {
  it("renders plain text when no html provided", () => {
    const { container } = render(
      <EmailRenderer html={null} text="Hello world" />,
    );
    expect(container.querySelector("iframe")).toBeTruthy();
  });

  it("renders html content in iframe", () => {
    const { container } = render(
      <EmailRenderer html="<p>Hello</p>" text={null} />,
    );
    expect(container.querySelector("iframe")).toBeTruthy();
  });

  describe("signature white → transparent", () => {
    const SIG_HTML =
      `<p>${"Testo del messaggio abbastanza lungo. ".repeat(12)}</p>` +
      `<div class="gmail_signature"><p>Mario Rossi</p><img src="https://x.test/logo.png"></div>`;

    function srcdocFor(theme: string, toggle: boolean): string {
      uiState.theme = theme;
      uiState.signatureWhiteTransparent = toggle;
      const { container, unmount } = render(<EmailRenderer html={SIG_HTML} text={null} />);
      const doc = (container.querySelector("iframe") as HTMLIFrameElement).srcdoc;
      unmount();
      return doc.replace(/nonce: NONCE|var NONCE = '[^']*'/g, "");
    }

    afterEach(() => {
      uiState.theme = "light";
      uiState.signatureWhiteTransparent = false;
    });

    it("dark + toggle on: srcdoc contains the w2a filter and marks signature images", () => {
      const doc = srcdocFor("dark", true);
      expect(doc).toContain('id="melo-w2a"');
      expect(doc).toMatch(/<img[^>]*class="[^"]*melo-sig-img/);
      expect(doc).toMatch(/<img[^>]*data-melo-sig="0"/);
      expect(doc).toContain("type!=='sigAlpha'");
      expect(doc).toMatch(/img\.melo-sig-img:not\(\.melo-sig-alpha\)\s*\{\s*filter:\s*url\(#melo-w2a\)\s+invert\(1\)\s+hue-rotate\(180deg\)/);
    });

    it("toggle off or light theme: srcdoc unchanged", () => {
      const darkOff = srcdocFor("dark", false);
      expect(darkOff).not.toContain("melo-w2a");
      expect(darkOff).not.toContain("melo-sig");
      expect(srcdocFor("light", true)).toBe(srcdocFor("light", false));
      // Off adds nothing, not even blank lines: the img rule is followed directly by the next rule.
      expect(darkOff).toMatch(/hue-rotate\(180deg\); \}\n {4}video/);
    });
  });
});
