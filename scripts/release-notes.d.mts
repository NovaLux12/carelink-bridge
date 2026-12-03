/**
 * Types for `release-notes.mjs`.
 *
 * The script is plain ESM because `release.yml` runs it before any build step,
 * so it cannot depend on compiled output. This declaration gives the test file
 * a typed import without turning on `allowJs` for the whole project.
 */

/** Join hard-wrapped CHANGELOG prose into paragraphs that render correctly. */
export declare function unwrapForRelease(text: string): string;
