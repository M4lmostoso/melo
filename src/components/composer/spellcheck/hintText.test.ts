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
});
