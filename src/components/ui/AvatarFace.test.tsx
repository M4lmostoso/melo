import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AvatarFace } from "./AvatarFace";
import { useContactsStore } from "@/stores/contactsStore";

describe("AvatarFace", () => {
  beforeEach(() => {
    useContactsStore.setState({
      ownAvatars: { "me@work.it": "data:image/jpeg;base64,ME" },
      contactAvatars: {},
      gravatarEnabled: false,
    });
  });

  it("shows the picture when there is one", () => {
    const { container } = render(<AvatarFace email="me@work.it" initial="M" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,ME");
    expect(screen.queryByText("M")).toBeNull();
  });

  it("shows the initial when there is none", () => {
    const { container } = render(<AvatarFace email="other@x.it" initial="O" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("O")).toBeTruthy();
  });

  it("falls back to the initial when the picture fails, and does not retry it", () => {
    useContactsStore.setState({ gravatarEnabled: true });
    const first = render(<AvatarFace email="nobody@x.it" initial="N" />);
    const img = first.container.querySelector("img")!;
    fireEvent.error(img);
    expect(first.container.querySelector("img")).toBeNull();
    expect(screen.getByText("N")).toBeTruthy();
    first.unmount();

    // A new row for the same sender does not request the missing picture again.
    const second = render(<AvatarFace email="nobody@x.it" initial="N" />);
    expect(second.container.querySelector("img")).toBeNull();
  });
});
