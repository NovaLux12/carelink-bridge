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
import os from 'node:os';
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

  // ⚠ POSITIVE ASSERTION, because the four checks above are all ABSENT-string
  // tests (#318). A bundle whose daemon branch became a no-op — main() returning
  // early, a swallowed exception, an `if` that stopped guarding the config read —
  // prints NOTHING, contains none of those needles, and passed this smoke as
  // "the bundle loads (module graph resolved)". Measured: an empty output is a
  // green run under the old check, which makes the probe unable to fail for the
  // one reason it exists.
  //
  // So the probe must also prove the program actually RAN and reached its config
  // validation. `Missing CARELINK_USERNAME` is the bridge's own message: it
  // cannot appear unless the module graph loaded AND main() got as far as
  // reading configuration. Exit status is asserted too — a zero-exit daemon with
  // no configuration would be a silent-failure regression of its own.
  const reachedConfig = /Missing .*CARELINK_USERNAME|CARELINK_USERNAME.*(missing|required)/i.test(output);
  if (!reachedConfig || probe.status === 0) {
    console.error('\nthe bundle produced no expected startup error:');
    console.error(`  exit status: ${probe.status} (0 means it exited cleanly with NO configuration)`);
    console.error(`  expected:    a "Missing CARELINK_USERNAME" error and a non-zero exit`);
    console.error(`  output was ${output.trim() === '' ? 'EMPTY' : 'not empty'}:`);
    console.error('\n--- output ---\n' + output.split('\n').slice(0, 25).join('\n'));
    console.error(
      '\nA bundle that starts and then does nothing is a no-op daemon. Every other\n' +
        'check in this probe looks for a string that would be ABSENT in that case,\n' +
        'so this assertion is the one that notices.',
    );
    process.exit(1);
  }

  console.log('smoke    the bundle loads (module graph resolved)');

  // The bundle must expose doctor and login, not just the daemon. Shipping
  // without them is exactly the gap #146 closed for Docker, and it is invisible
  // unless something asks: `main.ts` does not import either module, so a bundle
  // built from it silently contains neither.
  //
  // ── WHY THE "RUNS ONCE" CHECKS LIVE HERE ─────────────────────────────────
  //
  // These used to be three `it.skipIf(!isFresh)` tests in
  // `test/bundle-subcommands.test.ts`. They asserted that each subcommand runs
  // its CLI exactly ONCE: every CLI module self-executes behind an
  // `isMainModule` guard comparing `process.argv[1]` with `import.meta.url`,
  // and in a bundle those are the same file, so the guard was true for every
  // bundled module at once — `doctor` and `login` each ran twice. The symptom
  // was a doubled banner; the consequences were a repeated network probe and an
  // interactive prompt asking for the OAuth redirect URL a second time.
  //
  // They never ran. `isFresh` needs `dist-bundle/`, and CI runs `npm test`
  // (ci.yml:57) BEFORE `npm run bundle` (ci.yml:82), so on every PR and every
  // tag the tests skipped — a green tick over an unexecuted assertion. A skip
  // that is indistinguishable from a pass is the same class of defect as the
  // tautology in `test/atomic-write.test.ts`.
  //
  // So they moved to where the artefact exists BY CONSTRUCTION. This script is
  // the only thing that builds `dist-bundle/`, it already spawns `doctor` and
  // `--help` to prove the module graph loads, and it runs in every CI leg on
  // every PR and tag. Nothing here can skip: if the bundle is stale that is
  // because this very run just wrote it.
  const count = (haystack, needle) => haystack.split(needle).length - 1;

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

  // Runs ONCE, not twice. Both counts matter: the banner appears exactly once
  // when the dispatcher alone calls `doctorCli()`, and twice when `doctor.ts`'s
  // own `isMainModule` guard also fires. The banner is the cheapest observable;
  // the usage line is the human-visible one.
  const doctorRuns = count(subOut, 'carelink-bridge doctor');
  const doctorEnvLoads = count(subOut, 'injected env');
  if (doctorRuns !== 1 || doctorEnvLoads !== 1) {
    console.error(
      `\n\`doctor\` did not run exactly once through the bundle ` +
        `(banner ${doctorRuns}x, expected 1; dotenv ${doctorEnvLoads}x, expected 1).\n` +
        'A count of 2 means the module\'s own isMainModule guard fired as well as\n' +
        'the dispatcher — the double-run bug. Every probe would repeat, and `login`\n' +
        'would ask the user to paste the OAuth URL twice.',
    );
    console.error('\n--- output ---\n' + subOut.split('\n').slice(0, 25).join('\n'));
    process.exit(1);
  }
  console.log('check    `doctor` runs its CLI once, not twice');

  const help = spawnSync(process.execPath, [OUT_FILE, '--help'], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
  });
  const helpOut = `${help.stdout ?? ''}${help.stderr ?? ''}`;
  if (!helpOut.includes('carelink-bridge doctor')) {
    console.error('\nthe bundle has no --help output listing its subcommands');
    process.exit(1);
  }
  // `--help` is pure output: it must not load dotenv, probe the network, or
  // implicitly run a subcommand. And the usage line appears EXACTLY once — the
  // doubled-banner bug printed it twice.
  //
  // The needle includes a trailing space on purpose. The usage column is padded
  // with trailing spaces, so a bare 'carelink-bridge doctor\n' never matches and
  // an assertion built on it silently measures nothing (that mistake was in the
  // test this replaces).
  const helpEnvLoads = count(helpOut, 'injected env');
  const helpUsageLines = count(helpOut, 'carelink-bridge doctor ');
  if (helpEnvLoads !== 0 || helpUsageLines !== 1) {
    console.error(
      `\n\`--help\` did not behave like pure output ` +
        `(dotenv ${helpEnvLoads}x, expected 0; usage line ${helpUsageLines}x, expected 1).`,
    );
    process.exit(1);
  }
  console.log('smoke    `--help` lists the subcommands');
  console.log('check    `--help` runs nothing and lists each subcommand once');

  // `login` must also run ONCE. It is the interactive one, so the doubled run
  // asked the user to paste the OAuth redirect URL a second time.
  //
  // Run in a throwaway copy of the bundle with a `logindata.json` beside it:
  // `loginCli()` returns immediately when that file exists, which keeps this
  // non-interactive and keeps the token out of `dist-bundle/` (where the
  // operator's real one lives). Copying is safe because the whole point of the
  // single-file build is that it needs nothing but Node beside it.
  const loginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-bundle-login-'));
  let loginFailure = '';
  try {
    const loginBundle = path.join(loginDir, 'carelink-bridge.mjs');
    fs.copyFileSync(OUT_FILE, loginBundle);
    fs.writeFileSync(
      path.join(loginDir, 'logindata.json'),
      JSON.stringify({
        access_token: 'header.payload.sig',
        refresh_token: 'refresh-token-value',
        client_id: 'client',
        token_url: 'https://example.com/oauth/token',
        scope: 'openid profile',
        audience: 'carepartner.patient.us',
      }),
    );
    const login = spawnSync(process.execPath, [loginBundle, 'login'], {
      cwd: loginDir,
      encoding: 'utf-8',
      timeout: 60_000,
      stdio: 'pipe',
      input: '',
      env: { ...process.env, CARELINK_USERNAME: '', CARELINK_PASSWORD: '', API_SECRET: '', NS: '' },
    });
    const loginOut = `${login.stdout ?? ''}${login.stderr ?? ''}`;
    const regionLines = count(loginOut, 'Region:');
    // <= 1 rather than === 1: a bundle built without the dotenv banner would
    // legitimately print none, and that is not the defect being guarded.
    const loginEnvLoads = count(loginOut, 'injected env');
    if (regionLines !== 1 || loginEnvLoads > 1) {
      loginFailure =
        `\n\`login\` did not run exactly once through the bundle ` +
        `(Region banner ${regionLines}x, expected 1; dotenv ${loginEnvLoads}x, expected <=1).\n` +
        '\n--- output ---\n' + loginOut.split('\n').slice(0, 25).join('\n');
    } else {
      console.log('check    `login` runs its CLI once, not twice');
    }
  } finally {
    fs.rmSync(loginDir, { recursive: true, force: true });
  }
  if (loginFailure) {
    console.error(loginFailure);
    process.exit(1);
  }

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
