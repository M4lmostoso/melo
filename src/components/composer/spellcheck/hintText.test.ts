import { describe, it, expect } from "vitest";
import { htmlToHintText } from "./hintText";

describe("htmlToHintText", () => {
  it("strips tags and collapses whitespace", () => {
    expect(htmlToHintText("<p>Hello <b>world</b></p>\n<p>again</p>")).toBe("Hello world again");
  });

  it("returns null for empty or tag-only input", () => {
    expect(htmlToHintText(null)).toBeNull();
    expect(htmlToHintText("")).toBeNull();
    expect(htmlToHintText("<p> </p><br>")).toBeNull();
  });

  it("ignores style, script and title text", () => {
    const html =
      "<html><head><title>Oggetto</title><style>p { color: red }</style></head>" +
      "<body><style>.x { margin: 0 }</style><p>Hello</p>\n<script>var a = 1;</script>\n<p>world</p></body></html>";
    expect(htmlToHintText(html)).toBe("Hello world");
  });
});
