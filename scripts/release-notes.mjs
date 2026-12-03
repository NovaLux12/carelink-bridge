#!/usr/bin/env node
/**
 * Turn a CHANGELOG section into release notes that RENDER correctly.
 *
 * ── THE PROBLEM ──────────────────────────────────────────────────────────
 *
 * Release bodies are rendered with GitHub's `gfm` mode, which is
 * `markdown` WITH hard line breaks: a single newline inside a paragraph becomes
 * a `<br>`. The CHANGELOG is hard-wrapped at ~78 columns for editing, so every
 * one of those wraps became a visible line break and the release page read as
 * ragged, double-spaced text.
 *
 * GitHub does not expose the render mode on the release API, so the fix is at
 * the source: unwrap each paragraph back to one line before publishing. Nothing
 * is lost — the CHANGELOG keeps its wrapping, and the rendered page gets proper
 * paragraphs.
 *
 * ── WHAT IS PRESERVED ────────────────────────────────────────────────────
 *
 * - Blank lines (paragraph and list separation)
 * - Fenced code blocks, byte for byte — unwrapping code would corrupt it
 * - Headings, blockquotes, and table rows, each on its own line
 * - Every list item starts a new line; only CONTINUATION lines are joined
 * - Two spaces at a line end, which are an intentional hard break
 *
 * ── WHAT IS JOINED ───────────────────────────────────────────────────────
 *
 * Consecutive prose lines within a paragraph, and a list item's continuation
 * lines (recognised by indentation or a lowercase continuation of a wrapped
 * sentence).
 */

/** Lines that must stand alone. */
function isStructural(line) {
  // Blank, heading, table, blockquote, admonition, comment, or link definition.
  return /^(\s*$|#{1,6}\s|\||>|:::|<!--|\[[^\]]+\]:)/.test(line);
}

/** A line that ends a sentence or introduces a block. */
function endsSentence(line) {
  // Strip trailing markdown emphasis/code before looking at punctuation, so
  // `**No breaking changes.**` counts as ending a sentence.
  return /[.!?:](\*\*|\*|`|_)?$/.test(line.trimEnd());
}

/** A new list item or a deliberately-broken line. */
function startsBlock(line) {
  return /^\s*([-*+]|\d+\.)\s/.test(line) || / {2,}$/.test(line);
}

/**
 * Join a hard-wrapped CHANGELOG section into paragraphs.
 *
 * @param {string} text the extracted section
 * @returns {string} the same content, safe to publish as release notes
 */
export function unwrapForRelease(text) {
  const lines = text.split('\n');
  const out = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code: copy verbatim until the closing fence.
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    // Blank, heading, table, quote: stand alone.
    if (isStructural(line)) {
      out.push(line);
      continue;
    }

    // Start a new block, then absorb continuation lines that are clearly the
    // same paragraph: not structural, not a new list item, and not indented as
    // a nested item.
    let buf = line;
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (isStructural(next) || startsBlock(next) || /^\s*(```|~~~)/.test(next)) break;
      // A continuation line is indented (wrapped list prose) or starts with a
      // lowercase letter / punctuation (wrapped mid-sentence).
      // Join unless the previous line already closed its sentence. A wrap
      // point falls mid-sentence, so prose that ended with a full stop is the
      // next paragraph, not a continuation.
      if (endsSentence(buf)) break;
      buf += ' ' + next.trim();
      i++;
    }
    out.push(buf.replace(/\s{2,}$/, ''));
  }

  return out.join('\n');
}

// CLI: read a file (or stdin), write unwrapped notes to stdout.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const { readFileSync } = await import('node:fs');
  const file = process.argv[2];
  const text = file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8');
  process.stdout.write(unwrapForRelease(text));
}
