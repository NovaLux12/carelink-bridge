import { describe, it, expect } from 'vitest';
import { unwrapForRelease } from '../scripts/release-notes.mjs';

/**
 * Release bodies render with GitHub's `gfm` mode, which is markdown WITH hard
 * line breaks: a single newline inside a paragraph becomes a <br>. The CHANGELOG
 * is hard-wrapped at ~78 columns for editing, so every wrap became a visible
 * break and the release page read as ragged, double-spaced text.
 *
 * GitHub does not expose the render mode on the release API, so the fix is to
 * unwrap the paragraphs before publishing.
 */
describe('unwrapForRelease()', () => {
  it('joins a hard-wrapped paragraph into one line', () => {
    const input = 'A hardening release across the whole pipeline. Every fix\nbelow was found by an audit and every one has a test.';
    expect(unwrapForRelease(input)).toBe(
      'A hardening release across the whole pipeline. Every fix below was found by an audit and every one has a test.',
    );
  });

  it('keeps paragraph breaks', () => {
    const out = unwrapForRelease('First\nparagraph.\n\nSecond\nparagraph.');
    expect(out.split('\n')).toEqual(['First paragraph.', '', 'Second paragraph.']);
  });

  it('does not join two sentences that were separate lines', () => {
    // A line ending in a full stop is the end of a paragraph, not a wrap point —
    // joining these would run two thoughts together.
    const out = unwrapForRelease('The first point.\nThe second point.');
    expect(out.split('\n')).toHaveLength(2);
  });

  it('keeps every list item on its own line', () => {
    const input = '- first item\n- second item\n- third item';
    expect(unwrapForRelease(input).split('\n')).toHaveLength(3);
  });

  it('joins a wrapped list item but keeps the next item separate', () => {
    const input = '- **A bold claim that needs\n  wrapping across lines.**\n- another item';
    const out = unwrapForRelease(input).split('\n');
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('needs wrapping across lines');
    expect(out[1]).toBe('- another item');
  });

  it('leaves fenced code untouched', () => {
    const input = '```\nline one\nline two\n```';
    expect(unwrapForRelease(input)).toBe('```\nline one\nline two\n```');
  });

  it('keeps headings and table rows on their own lines', () => {
    const out = unwrapForRelease('### Fixed\n\n| a | b |\n| - | - |\n| 1 | 2 |');
    expect(out.split('\n')).toEqual(['### Fixed', '', '| a | b |', '| - | - |', '| 1 | 2 |']);
  });

  it('does not join across a deliberate hard break', () => {
    // Two trailing spaces are an intentional <br> in markdown; joining would
    // silently delete the author's break.
    const out = unwrapForRelease('First half.  \nSecond half.');
    expect(out.split('\n')).toHaveLength(2);
  });

  it('keeps link definitions on their own lines', () => {
    const out = unwrapForRelease('[Unreleased]: https://example.com/a\n[0.5.8]: https://example.com/b');
    expect(out.split('\n')).toHaveLength(2);
  });
});
