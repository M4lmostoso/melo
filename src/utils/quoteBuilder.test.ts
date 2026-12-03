import { buildReplyQuote, buildForwardQuote, type QuotableMessage } from "./quoteBuilder";

const msg = (over: Partial<QuotableMessage> = {}): QuotableMessage => ({
  from_name: "Melki, Benjamin",
  from_address: "benjamin.melki@suez.com",
  date: Date.UTC(2026, 8, 23, 8, 28, 55),
  subject: "RE: réunion TME/Suez",
  to_addresses: "Mirko Landenna <m.landenna@termomeccanica.com>",
  body_html: "<p>Bonjour</p>",
  body_text: null,
  ...over,
});

describe("buildReplyQuote", () => {
  it("quotes a comma-bearing display name in the attribution line", () => {
    const html = buildReplyQuote(msg());
    expect(html).toContain('&quot;Melki, Benjamin&quot; &lt;benjamin.melki@suez.com&gt; wrote:');
    // The bare form was unreadable: "…, Melki, Benjamin <…> wrote:"
    expect(html).not.toContain("Melki, Benjamin &lt;");
  });

  it("leaves a plain display name unquoted", () => {
    const html = buildReplyQuote(msg({ from_name: "Anna Bianchi", from_address: "a@x.com" }));
    expect(html).toContain("Anna Bianchi &lt;a@x.com&gt; wrote:");
  });

  it("falls back to the bare address when there is no display name", () => {
    const html = buildReplyQuote(msg({ from_name: null }));
    expect(html).toContain("benjamin.melki@suez.com wrote:");
  });

  it("keeps the quoted body and returns '' for no messages", () => {
    expect(buildReplyQuote(msg())).toContain("Bonjour");
    expect(buildReplyQuote(undefined)).toBe("");
  });

  it("quotes exactly one message — its body already carries the history", () => {
    const html = buildReplyQuote(msg({ body_html: "<p>newer</p><blockquote>older</blockquote>" }));
    expect(html.match(/border-left/g)).toHaveLength(1);
    expect(html).toContain("newer");
    expect(html).toContain("older");
  });
});

describe("buildForwardQuote", () => {
  it("emits localized headers with a quoted sender name", () => {
    const html = buildForwardQuote(msg());
    expect(html).toContain("---------- Forwarded message ---------");
    expect(html).toContain('From: &quot;Melki, Benjamin&quot; &lt;benjamin.melki@suez.com&gt;');
    expect(html).toContain("Subject: RE: réunion TME/Suez");
    expect(html).toContain("To: Mirko Landenna &lt;m.landenna@termomeccanica.com&gt;");
  });

  it("quotes only the forwarded message, once", () => {
    // Quoting the whole thread made a 55-message forward ~30 MB.
    const html = buildForwardQuote(msg({ body_html: "<p>the forwarded mail</p>" }));
    expect(html).toContain("the forwarded mail");
    expect(html.match(/Forwarded message/g)).toHaveLength(1);
    expect(html.match(/From:/g)).toHaveLength(1);
    expect(html).not.toContain("Previous message");
  });

  it("lists the original Cc recipients after To", () => {
    const html = buildForwardQuote(
      msg({ cc_addresses: "Catherine VIARD-OBERLE <c.viard@naldeo.com>, jf@x.fr" }),
    );
    expect(html).toContain("Cc: Catherine VIARD-OBERLE &lt;c.viard@naldeo.com&gt;, jf@x.fr");
    expect(html.indexOf("Cc:")).toBeGreaterThan(html.indexOf("To:"));
  });

  it("omits the Cc line when the original had no Cc", () => {
    expect(buildForwardQuote(msg({ cc_addresses: null }))).not.toContain("Cc:");
    expect(buildForwardQuote(msg({ cc_addresses: "  " }))).not.toContain("Cc:");
  });

  it("falls back to the escaped text body", () => {
    const html = buildForwardQuote(msg({ body_html: null, body_text: "a < b" }));
    expect(html).toContain("a &lt; b");
  });

  it("returns '' for no message", () => {
    expect(buildForwardQuote(undefined)).toBe("");
  });
});
