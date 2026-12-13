/**
 * Title-cases a person name for display: "MARIO ROSSI" -> "Mario Rossi".
 * Capitalizes the first letter after a start, space, hyphen or apostrophe,
 * and collapses runs of whitespace.
 */
export function titleCaseName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/(^|[\s\-'’])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());
}
