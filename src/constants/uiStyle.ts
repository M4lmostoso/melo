/**
 * Shared class strings for the "Schede" (cards) UI style. Every class is
 * `cards:`-prefixed, so the classic style is untouched. Kept as literals here
 * so Tailwind's scanner picks them up.
 *
 * Note: a `cards:` utility always wins over a base utility setting the same
 * property (it is emitted later), so never put a property here that a user of
 * the constant relies on from its base classes (e.g. overflow on a panel that
 * scrolls itself).
 */

/** Card look (radius, border, shadow) without clipping — for self-scrolling panels. */
export const CARD_SURFACE =
  "cards:rounded-(--card-radius) cards:border cards:border-border-primary cards:shadow-(--card-shadow)";

/** A top-level panel whose content scrolls in an inner element. */
export const CARD_PANEL =
  "cards:rounded-(--card-radius) cards:border cards:border-border-primary cards:shadow-(--card-shadow) cards:overflow-hidden";
