// CHANGELOG section lookup for `release-prepare.mjs`, shared with its tests.
//
// WHY THIS IS A SEPARATE MODULE
// -----------------------------
// `release-prepare.mjs` used to build two `new RegExp(...)` patterns from the
// `--version` command-line argument (escaping dots with `target.replace(/./g,
// '\\.')`). CodeQL flagged both the regex construction
// (`js/regex-injection`) and the escaping (`js/incomplete-sanitization`): the
// escape did not touch backslashes, and a pattern built from input is one edit
// away from being injectable however the input is validated today.
//
// The version is a fixed `X.Y.Z` string, so it needs no pattern at all — a
// heading (`## [0.6.0]`) and a link definition (`[0.6.0]:`) are literal line
// PREFIXES. `startsWith` on the raw string says the same thing and cannot be
// made to match more than the exact text.
//
// Extracted so the two properties are asserted by a test rather than trusted:
//   1. it finds the exact heading and its section bounds, and
//   2. it treats its argument LITERALLY — `0.6.0` does not match `0x6y0`.

/**
 * Locate the `## [version]` section in CHANGELOG lines.
 *
 * @param {string[]} lines CHANGELOG.md split on '\n'
 * @param {string} version the release version, matched literally
 * @returns {{ heading: number, end: number } | undefined}
 *   `heading` is the index of the `## [version]` line; `end` is the index of the
 *   next `## [` heading (or lines.length). `undefined` when the heading is absent.
 */
export function findChangelogSection(lines, version) {
  const prefix = `## [${version}]`;
  const heading = lines.findIndex((line) => line.startsWith(prefix));
  if (heading === -1) return undefined;
  let end = lines.length;
  for (let i = heading + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## [')) {
      end = i;
      break;
    }
  }
  return { heading, end };
}

/**
 * Count the non-empty body lines of the `## [version]` section.
 *
 * `release.yml` requires at least three; the count is of lines AFTER the
 * heading and BEFORE the next `## [` heading, ignoring blank lines.
 *
 * @param {string[]} lines CHANGELOG.md split on '\n'
 * @param {string} version the release version, matched literally
 * @returns {number | undefined} `undefined` when the section does not exist
 */
export function changelogSectionBodyLines(lines, version) {
  const section = findChangelogSection(lines, version);
  if (!section) return undefined;
  return lines.slice(section.heading + 1, section.end).filter((l) => l.trim() !== '').length;
}

/**
 * True when a `[version]:` link definition line exists (anywhere in the file).
 *
 * `release-prepare.mjs` inserts one above the first `[x.y.z]:` when absent.
 *
 * @param {string[]} lines CHANGELOG.md split on '\n'
 * @param {string} version the release version, matched literally
 * @returns {boolean}
 */
export function hasChangelogLinkDefinition(lines, version) {
  const prefix = `[${version}]:`;
  return lines.some((line) => line.startsWith(prefix));
}
