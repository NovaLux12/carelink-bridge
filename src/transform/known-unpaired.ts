/**
 * Shared bound + merge helper for the unpaired MEAL identifiers main.ts
 * remembers between polls (#358).
 *
 * Lives in its own module so persistent-state.ts can clamp the list without
 * importing (and thereby appearing to reference) the treatments mapper.
 */
export const KNOWN_UNPAIRED_ID_LIMIT = 200;

/**
 * Merge the identifiers just seen with the remembered list, newest last,
 * de-duplicated, bounded to `limit`. Pure so main.ts's state policy is testable.
 */
export function mergeKnownUnpairedIds(
  existing: readonly string[],
  current: readonly string[],
  limit: number = KNOWN_UNPAIRED_ID_LIMIT,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = current.length - 1; i >= 0; i--) {
    const id = current[i];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (let i = existing.length - 1; i >= 0; i--) {
    const id = existing[i];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  out.reverse();
  return out.slice(-Math.max(0, limit));
}
