#!/usr/bin/env node
/**
 * Build a single-file bundle of the bridge (issue #143, ADR 0009).
 *
 * WHAT THIS IS AND IS NOT
 * -----------------------
 * This produces ONE JavaScript file containing the whole program, puppeteer
 * included. It is a *bundle*, not a static binary: `node:` builtins are still
 * resolved from the host, so the artefact needs Node >= 22.12 to run. A truly
 * self-contained executable would need a Node SEA or a tool that embeds the
 * runtime, which is a separate decision and is NOT made here.
 *
 * Chromium is not included and cannot be. `puppeteer-core` never downloads a
 * browser — that is precisely what distinguishes it from `puppeteer` — so a
 * host with no Chrome still uses Strategy 3's terminal-paste login. Bundling
 * changes how the program is shipped, not whether a browser exists.
 *
 * WHY THE BANNER IS NOT OPTIONAL
 * ------------------------------
 * Two separate traps, both measured (ADR 0009):
 *
 *   1. ESM output dies with `Dynamic require of "fs" is not supported` unless a
 *      `createRequire` shim is injected. Any CommonJS-syntax dependency in the
 *      graph hits this, so it is an ESM bundling fact rather than a puppeteer
 *      one.
 *   2. The shim's identifier MUST be namespaced. `puppeteer-core` inlines its
 *      own `createRequire`, and a plain `import { createRequire }` banner
 *      collides with it: `Identifier 'createRequire' has already been
 *      declared`. That failure only appears in the fully-inlined build, so a
 *      spike that stops at `--external:puppeteer-core` reaches the opposite
 *      conclusion.
 *
 * The build then RUNS the artefact's `--version`-ish path to prove it starts,
 * because "it bundled" and "it works" are different claims and this repo has
 * already shipped a green thing that did nothing.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'dist-bundle');
const OUT_FILE = path.join(OUT_DIR, 'carelink-bridge.mjs');

const CREATE_REQUIRE_BANNER =
  "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);";

async function main() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  await build({
    // NOT `main.ts`: that entry ships the daemon only, with no doctor and no
    // standalone login (#146's gap, reintroduced in a new distribution path).
    // `bundle-main.ts` adds subcommand dispatch on top of the same modules.
    entryPoints: [path.join(ROOT, 'src', 'bundle-main.ts')],
    outfile: OUT_FILE,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    // Inlined deliberately: the whole point of #143 was establishing that
    // puppeteer survives this. Marking it external would make the artefact need
    // node_modules and would answer the wrong question.
    banner: { js: CREATE_REQUIRE_BANNER },
    // Tells `siblingDataFile` that this build has no `dist/` directory above
    // it, so `logindata.json` / `state.json` belong beside the .mjs rather than
    // at a package root. A runtime guess cannot distinguish "bundle dropped in
    // some directory" from "compiled source inside dist/", so this is decided
    // at build time (src/data-paths.ts explains why it matters).
    define: { __CARELINK_BUNDLED__: 'true' },
    // ESM output with a bundled CJS dependency cannot use `import.meta.url`
    // replacements that esbuild would otherwise leave to the runtime; the
    // banner handles it. Keep the source map so a stack trace in a user's issue
    // still points at src/.
    sourcemap: 'linked',
    logLevel: 'warning',
  });

  const st = fs.statSync(OUT_FILE);
  const sizeMb = (st.size / 1_048_576).toFixed(1);
  console.log(`bundled  ${path.relative(ROOT, OUT_FILE)}  (${sizeMb} MB)`);

  // A bundle that cannot start is not a bundle. Run it with no configuration:
  // the expected outcome is the bridge's own "Missing CARELINK_USERNAME" error,
  // which proves the module graph loaded. Any SyntaxError / ERR_MODULE_NOT_FOUND
  // / "Dynamic require" would mean the build is broken, so assert on those.
  const probe = spawnSync(process.execPath, [OUT_FILE], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, CARELINK_USERNAME: '', CARELINK_PASSWORD: '', API_SECRET: '', NS: '' },
  });
  const output = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;

  const fatal = [
    ['Dynamic require of', 'the createRequire banner is missing or the wrong shape'],
    ["Identifier 'createRequire' has already been declared", 'the banner identifier collided with a bundled dependency'],
    ['ERR_MODULE_NOT_FOUND', 'a dependency was left external and cannot resolve'],
    ['SyntaxError', 'the bundle did not parse'],
  ].filter(([needle]) => output.includes(needle));

  if (fatal.length > 0) {
    console.error('\nthe bundle built but does not load:');
    for (const [needle, why] of fatal) console.error(`  ${needle} -> ${why}`);
    console.error('\n--- output ---\n' + output.split('\n').slice(0, 25).join('\n'));
    process.exit(1);
  }

  console.log('smoke    the bundle loads (module graph resolved)');

  // The bundle must expose doctor and login, not just the daemon. Shipping
  // without them is exactly the gap #146 closed for Docker, and it is invisible
  // unless something asks: `main.ts` does not import either module, so a bundle
  // built from it silently contains neither.
  const sub = spawnSync(process.execPath, [OUT_FILE, 'doctor'], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, CARELINK_USERNAME: '', CARELINK_PASSWORD: '', API_SECRET: '', NS: '' },
  });
  const subOut = `${sub.stdout ?? ''}${sub.stderr ?? ''}`;
  const missing = [
    ['carelink-bridge doctor', 'the doctor subcommand did not run'],
    ['Config (.env)', 'doctor ran but produced no config row'],
  ].filter(([needle]) => !subOut.includes(needle));

  if (missing.length > 0) {
    console.error('\nthe bundle ships no working `doctor` subcommand:');
    for (const [, why] of missing) console.error(`  ${why}`);
    console.error('\n--- output ---\n' + subOut.split('\n').slice(0, 25).join('\n'));
    console.error('\nA bundle without doctor is the same gap as #146. Build from');
    console.error('src/bundle-main.ts, not src/main.ts.');
    process.exit(1);
  }

  console.log('smoke    `doctor` subcommand present and reporting');

  const help = spawnSync(process.execPath, [OUT_FILE, '--help'], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (!`${help.stdout ?? ''}`.includes('carelink-bridge doctor')) {
    console.error('\nthe bundle has no --help output listing its subcommands');
    process.exit(1);
  }
  console.log('smoke    `--help` lists the subcommands');

  // The dispatcher used to call `doctorCli()` with NO arguments, so every flag
  // evaporated on the bundle: `--deep` printed the unauthenticated banner, ran
  // zero authenticated rows and still exited 0 with "All checks passed" (issue
  // #218). The existing smoke test ran `doctor` with no flags, which is exactly
  // why packaging could not see it. These two assertions are the ones that
  // would have.
  const deep = spawnSync(process.execPath, [OUT_FILE, 'doctor', '--deep'], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, CARELINK_QUIET: 'true' },
  });
  if (!`${deep.stdout ?? ''}`.includes('doctor --deep')) {
    console.error(
      '\nthe bundle dropped `--deep`: its banner must read "doctor --deep".\n' +
        'This means the dispatcher is not passing argv through to doctorCli().',
    );
    process.exit(1);
  }
  console.log('smoke    `doctor --deep` reaches doctor with its flag');

  const bogus = spawnSync(process.execPath, [OUT_FILE, 'doctor', '--bogus'], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (bogus.status !== 2) {
    console.error(
      `\nthe bundle accepted an unknown flag (exit ${bogus.status}, expected 2).\n` +
        'A silent no-op on a typo is how `--deep` went unnoticed in the first place.',
    );
    process.exit(1);
  }
  console.log('smoke    an unknown doctor flag exits 2');

  console.log(`\nrun it:  node ${path.relative(ROOT, OUT_FILE)} [doctor|login]`);
  console.log('note:    needs Node >= 22.12; Chromium is NOT included (see docs/adr/0009).');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
