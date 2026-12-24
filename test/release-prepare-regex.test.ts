import { describe, it, expect } from 'vitest';
import {
  findChangelogSection,
  changelogSectionBodyLines,
  hasChangelogLinkDefinition,
} from '../scripts/changelog-section.mjs';

/**
 * The CHANGELOG lookups `release-prepare.mjs` uses.
 *
 * WHY THIS EXISTS
 * ---------------
 * The script used to construct `new RegExp` from the `--version` argument
 * (CodeQL js/regex-injection alerts 1 & 2) and escaped dots with
 * `target.replace(/\./g, '\\.')`, which does not touch backslashes
 * (js/incomplete-sanitization alerts 8 & 9). The replacement matches the
 * version as a literal line prefix, so it cannot be read as a pattern at all.
 *
 * These tests pin that literal behaviour: a version with regex metacharacters
 * must NOT match a line that merely looks like it.
 */
describe('CHANGELOG section lookup matches the version literally', () => {
  const lines = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '- wip',
    '',
    '## [0.6.0] — 2026-12-24',
    '',
    '- one',
    '- two',
    '- three',
    '',
    '## [0.5.10] — 2026-12-16',
    '',
    '- old',
    '',
    '[0.6.0]: https://example.test/compare/v0.5.10...v0.6.0',
    '[0.5.10]: https://example.test/compare/v0.5.9...v0.5.10',
  ];

  it('finds the exact heading and ends at the next `## [` heading', () => {
    const s = findChangelogSection(lines, '0.6.0');
    expect(s).toEqual({ heading: 6, end: 12 });
  });

  it('counts only the non-empty lines in the section body', () => {
    expect(changelogSectionBodyLines(lines, '0.6.0')).toBe(3);
  });

  it('returns undefined for a version with no section, instead of throwing', () => {
    expect(findChangelogSection(lines, '0.9.9')).toBeUndefined();
    expect(changelogSectionBodyLines(lines, '0.9.9')).toBeUndefined();
  });

  it('does NOT let a dot match an arbitrary character (the old regex-escaping bug class)', () => {
    // `0x6y0` would match `^## \[0.6.0\]` if the dots were unescaped or the
    // pattern were constructed loosely. As a literal prefix it must not.
    expect(findChangelogSection(['## [0x6y0] — 2026-12-24'], '0x6y0')).toBeDefined();
    expect(findChangelogSection(['## [0x6y0] — 2026-12-24'], '0.6.0')).toBeUndefined();
  });

  it('treats regex metacharacters in the version as plain text', () => {
    // A version cannot contain these (validated X.Y.Z before the lookup), but
    // the lookup itself must not interpret them — that was the finding.
    expect(findChangelogSection(['## [0.*] — x'], '0.*')).toEqual({ heading: 0, end: 1 });
    expect(findChangelogSection(['## [0.6.0] — x'], '0.*')).toBeUndefined();
  });

  it('detects a `[version]:` link definition literally, and only as a line prefix', () => {
    expect(hasChangelogLinkDefinition(lines, '0.6.0')).toBe(true);
    expect(hasChangelogLinkDefinition(lines, '0.9.9')).toBe(false);
    // A mention inside prose is not a definition line.
    expect(hasChangelogLinkDefinition(['See [0.6.0]: the release'], '0.6.0')).toBe(false);
  });

  it('does not let a dot in the version match a different link line', () => {
    expect(hasChangelogLinkDefinition(['[0x6y0]: https://x'], '0.6.0')).toBe(false);
  });
});
