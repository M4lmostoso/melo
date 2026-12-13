import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

/**
 * Red is reserved for destructive actions, real errors and security warnings,
 * and always goes through the `danger` token (states that only need attention
 * use `warning`). A hand-written `red-500` escapes the token: it is the same
 * shade in every palette and theme, and it hides which of those meanings it has.
 */
const SRC = resolve(__dirname, "..");
const HARDCODED_RED = /\b(?:[a-z]+:)*(?:text|bg|border|ring|fill|stroke|from|via|to|outline|decoration|divide|shadow|accent|caret|placeholder)-red-\d{2,3}\b/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("semantic colors", () => {
  it("uses the danger/warning tokens instead of hand-written red-* classes", () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const lines = readFileSync(file, "utf-8").split("\n");
      return lines.flatMap((line, i) =>
        (line.match(HARDCODED_RED) ?? []).map((cls) => `${relative(SRC, file)}:${i + 1} ${cls}`),
      );
    });
    expect(offenders).toEqual([]);
  });
});
