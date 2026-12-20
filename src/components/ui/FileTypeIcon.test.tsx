import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { FileTypeIcon } from "./FileTypeIcon";

describe("FileTypeIcon", () => {
  it("tags the tile with the file kind", () => {
    const { container } = render(<FileTypeIcon mimeType="application/pdf" filename="Planimetria.pdf" />);
    expect(container.querySelector(".file-icon")?.getAttribute("data-kind")).toBe("pdf");
  });

  it("shows the real extension as a badge on large icons", () => {
    const { container } = render(<FileTypeIcon mimeType="application/octet-stream" filename="dump.dat" size={56} />);
    expect(container.querySelector(".file-icon-badge")?.textContent).toBe("DAT");
  });

  it("leaves the badge out on small icons and when there is no extension", () => {
    const small = render(<FileTypeIcon mimeType={null} filename="Offerta.docx" size={18} />);
    expect(small.container.querySelector(".file-icon-badge")).toBeNull();
    const noExt = render(<FileTypeIcon mimeType={null} filename="README" size={56} />);
    expect(noExt.container.querySelector(".file-icon-badge")).toBeNull();
  });
});
