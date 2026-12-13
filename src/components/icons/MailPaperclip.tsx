import { createLucideIcon } from "lucide-react";

/**
 * Envelope with a paperclip — Lucide has no such glyph. Same construction as
 * Lucide's `mail-plus`: the envelope's bottom-right corner is left open and a
 * small upright paperclip sits there. Used by the "Has attachments" smart
 * folder so it doesn't share the Attachments nav entry's Paperclip.
 */
export const MailPaperclip = createLucideIcon("mail-paperclip", [
  ["path", { d: "M22 10V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h9", key: "env" }],
  ["path", { d: "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7", key: "flap" }],
  ["path", { d: "M22 14v5a3 3 0 0 1-6 0v-5.5a1.5 1.5 0 0 1 3 0V18", key: "clip" }],
]);
