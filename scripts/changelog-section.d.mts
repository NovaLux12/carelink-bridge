/**
 * Types for `changelog-section.mjs`.
 *
 * Plain ESM because `release-prepare.mjs` runs under `node` directly (no build
 * step), so this declaration gives the test file a typed import without turning
 * on `allowJs` for the whole project.
 */

export declare function findChangelogSection(
  lines: string[],
  version: string,
): { heading: number; end: number } | undefined;

export declare function changelogSectionBodyLines(
  lines: string[],
  version: string,
): number | undefined;

export declare function hasChangelogLinkDefinition(lines: string[], version: string): boolean;
