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

  it("keeps dotted initials upper-case", () => {
    expect(titleCaseName("J.R. Smith")).toBe("J.R. Smith");
    expect(titleCaseName("j.r. smith")).toBe("J.R. Smith");
    expect(titleCaseName("MARIO J. ROSSI")).toBe("Mario J. Rossi");
  });

  it("keeps acronyms and mixed-case words in a normally written name", () => {
    expect(titleCaseName("IBM Italia")).toBe("IBM Italia");
    expect(titleCaseName("ufficio IBM")).toBe("Ufficio IBM");
    expect(titleCaseName("Ronald McDonald")).toBe("Ronald McDonald");
  });

  it("keeps a single all-caps word as written", () => {
    expect(titleCaseName("IBM")).toBe("IBM");
  });

  it("returns empty string for empty input", () => {
    expect(titleCaseName("")).toBe("");
  });
});
