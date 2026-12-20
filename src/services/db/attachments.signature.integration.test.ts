// @vitest-environment node
import { describe, it, expect, beforeAll } from "vitest";

// Node's built-in SQLite, imported through a variable so Vite never bundles it;
// an older runtime skips the suite (same pattern as searchQueryBuilder.integration).
type SqliteModule = typeof import("node:sqlite");
const sqliteSpecifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ sqliteSpecifier).catch(() => null)) as SqliteModule | null;
const DatabaseSync = sqlite?.DatabaseSync;
const describeSqlite = describe.skipIf(!DatabaseSync);
import { SIGNATURE_IMAGE_SQL } from "./attachments";

let db: InstanceType<NonNullable<typeof DatabaseSync>>;

function signatureIds(): string[] {
  const rows = db
    .prepare(
      `SELECT a.id FROM attachments a
       JOIN messages m ON a.message_id = m.id AND a.account_id = m.account_id
       WHERE a.is_inline = 0 AND a.content_id IS NULL AND ${SIGNATURE_IMAGE_SQL}
       ORDER BY a.id`,
    )
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

describeSqlite("SIGNATURE_IMAGE_SQL", () => {
  beforeAll(() => {
    db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE messages (id TEXT, account_id TEXT, from_address TEXT);
      CREATE TABLE attachments (id TEXT, message_id TEXT, account_id TEXT, filename TEXT,
        mime_type TEXT, size INTEGER, is_inline INTEGER DEFAULT 0, content_id TEXT);
    `);
    const msg = db.prepare("INSERT INTO messages VALUES (?, 'acc', ?)");
    const att = db.prepare("INSERT INTO attachments VALUES (?, ?, 'acc', ?, ?, ?, 0, NULL)");
    for (const [id, from] of [["m1", "anna@x.it"], ["m2", "anna@x.it"], ["m3", "bob@y.it"], ["m4", "bob@y.it"]]) msg.run(id, from);

    att.run("outlook-logo", "m1", "image001.png", "image/png", 21_767);
    att.run("outlook-screenshot", "m1", "image002.png", "image/png", 480_000);
    att.run("logo-a", "m1", "Gruppo CAP.jpg", "image/jpeg", 29_205);
    att.run("logo-b", "m2", "Gruppo CAP.jpg", "image/jpeg", 29_205);
    att.run("photo-a", "m3", "IMG_6177.jpeg", "image/jpeg", 3_540_594);
    att.run("photo-b", "m4", "IMG_6177.jpeg", "image/jpeg", 3_540_594);
    att.run("single-small", "m3", "logo-ATS.gif", "image/gif", 6_415);
    att.run("cross-sender", "m3", "comef.jpg", "image/jpeg", 24_823);
    att.run("cross-sender-2", "m1", "comef.jpg", "image/jpeg", 24_823);
    att.run("small-pdf", "m1", "image001.pdf", "application/pdf", 10_000);
    att.run("unknown-size", "m1", "image003.png", "image/png", null);
  });

  it("flags small Outlook-named images and small images repeated by the same sender", () => {
    expect(signatureIds()).toEqual(["logo-a", "logo-b", "outlook-logo"]);
  });

  it("never flags pasted screenshots, repeated photos, one-off images, other senders' copies or non-images", () => {
    const ids = signatureIds();
    for (const kept of ["outlook-screenshot", "photo-a", "photo-b", "single-small", "cross-sender", "cross-sender-2", "small-pdf", "unknown-size"]) {
      expect(ids).not.toContain(kept);
    }
  });
});
