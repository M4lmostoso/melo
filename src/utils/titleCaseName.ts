const hasLower = (s: string) => s !== s.toUpperCase();
const hasUpper = (s: string) => s !== s.toLowerCase();

/** "anna-maria" -> "Anna-Maria", "d'angelo" -> "D'Angelo". */
function capitalizeWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/(^|[-'’])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());
}

/**
 * Title-cases a person name for display: "MARIO ROSSI" -> "Mario Rossi",
 * "mario rossi" -> "Mario Rossi".
 *
 * What the sender wrote on purpose is kept:
 * - dotted initials stay upper-case ("J.R.", "j.r." -> "J.R.");
 * - in a normally written name, words already all upper-case (acronyms like
 *   "IBM") and mixed-case words ("McDonald") are left as they are;
 * - a single all-caps word ("IBM") is left as it is.
 * Only a multi-word name typed entirely in capitals is re-cased word by word.
 */
export function titleCaseName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";

  const allCaps = !words.some(hasLower);
  if (allCaps && words.length === 1) return words[0] ?? "";

  return words
    .map((word) => {
      if (word.includes(".")) return word.toUpperCase();
      if (allCaps || !hasUpper(word)) return capitalizeWord(word);
      return word;
    })
    .join(" ");
}
