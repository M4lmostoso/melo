import { titleCaseName } from "./titleCaseName";

describe("titleCaseName", () => {
  it("title-cases all-caps and all-lowercase names", () => {
    expect(titleCaseName("MARIO ROSSI")).toBe("Mario Rossi");
    expect(titleCaseName("mario rossi")).toBe("Mario Rossi");
  });

  it("capitalizes after hyphens and apostrophes", () => {
    expect(titleCaseName("anna-maria d'angelo")).toBe("Anna-Maria D'Angelo");
  });

  it("keeps particles capitalized like any other word", () => {
    expect(titleCaseName("luca de santis")).toBe("Luca De Santis");
  });

  it("collapses surrounding and repeated whitespace", () => {
    expect(titleCaseName("  giulia   verdi ")).toBe("Giulia Verdi");
  });

  it("returns empty string for empty input", () => {
    expect(titleCaseName("")).toBe("");
  });
});
