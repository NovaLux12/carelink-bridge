import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Set to `true` by the bundler (`npm run bundle` passes
 * `--define:__CARELINK_BUNDLED__=true`). Undeclared at runtime otherwise, which
 * is why every reference is guarded with `typeof`.
 */
declare const __CARELINK_BUNDLED__: boolean | undefined;

/** True when this code is inside the single-file bundle rather than `dist/`. */
export function isBundledBuild(): boolean {
  return typeof __CARELINK_BUNDLED__ !== 'undefined' && __CARELINK_BUNDLED__ === true;
}

/**
 * Walk up from `from` and return the first directory holding a `package.json`.
 * Bounded so a pathological path cannot scan the filesystem.
 */
function findPackageRoot(from: string, maxLevels = 6): string | undefined {
  let dir = from;
  for (let i = 0; i < maxLevels; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export interface DataPathOptions {
  /** Override the bundle detection (tests). */
  bundled?: boolean;
  /** Override root discovery (tests). Return `undefined` to simulate none. */
  findRoot?: (from: string) => string | undefined;
}

/**
 * Resolve a neighbouring data file (`logindata.json`, `state.json`) for
 * whichever layout the code is running in.
 *
 * THE PROBLEM THIS SOLVES
 * -----------------------
 * The token belongs at the package root, because that is what the docs,
 * `deploy/install.sh` and the systemd unit all expect. Four separate places
 * hardcoded how far up that was:
 *
 *   `dist/main.js`             -> `'..'`           correct
 *   `dist/login.js`            -> `'..'`           correct
 *   `dist/doctor.js`           -> `'..'`           correct
 *   `dist/carelink/client.js`  -> `'..', '..'`     correct
 *
 * and all four became wrong in the single-file bundle, which has no `dist/`
 * at all. Measured before this helper:
 *
 *   bundle at `/tmp/bundletest/carelink-bridge.mjs` + `'..'`     -> `/tmp/logindata.json`
 *   and the client's `'..', '..'`                                -> `/logindata.json`  (filesystem root)
 *
 * Two components of one program therefore read two different token files —
 * and under the hardened systemd unit the wrong one is not writable either, so
 * the symptom is a bare `EACCES` after the browser login has already
 * succeeded, with nothing naming the path.
 *
 * THE RULE
 * --------
 * - **Bundled:** the data file lives beside the `.mjs`. A bundle is meant to be
 *   dropped into a directory and run; nothing above it is meaningful.
 * - **Not bundled:** find the package root by walking up to the nearest
 *   `package.json`. That is correct for every source depth at once instead of
 *   encoding one depth per call site.
 *
 * Detection is a compile-time constant rather than a filesystem guess: a path
 * test like `basename === 'dist'` cannot see a nested source dir, and probing
 * for `package.json` at runtime gives the wrong answer for a bundle dropped
 * inside an unrelated project.
 */
export function siblingDataFile(
  metaUrl: string,
  filename: string,
  options: DataPathOptions = {},
): string {
  const from = path.dirname(fileURLToPath(metaUrl));

  const bundled = options.bundled ?? isBundledBuild();
  if (bundled) return path.join(from, filename);

  const findRoot = options.findRoot ?? ((d: string) => findPackageRoot(d));
  const root = findRoot(from);
  return path.join(root ?? from, filename);
}

/** Env var that overrides where `logindata.json` is read and written. */
export const LOGINDATA_PATH_ENV = 'CARELINK_LOGINDATA_FILE';

export interface LoginDataPathOptions extends DataPathOptions {
  /** Environment source (tests). Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Where `logindata.json` lives: `CARELINK_LOGINDATA_FILE` when set, otherwise
 * the sibling path from `siblingDataFile()`.
 *
 * WHY THE OVERRIDE EXISTS (#341)
 * -----------------------------
 * A container's token path was fixed at `/app/logindata.json` — the image's own
 * filesystem — so every rebuild and every recreate destroyed the credential and
 * cost a re-login. A bind-mounted *single file* cannot fix that either:
 * `writeLoginDataAtomic` writes a sibling `.tmp` and renames over the
 * destination, and `rename` onto a bind-mounted file returns `EBUSY` on `:ro`
 * and `:rw` alike (measured 2026-11-14, `deploy/README.md`).
 *
 * A directory volume has no such problem — the rename target is a real inode in
 * the volume — so pointing the token at a path *inside* the volume keeps it
 * across rebuilds. That is what this env var is for:
 *
 *     -v carelink-data:/data -e CARELINK_LOGINDATA_FILE=/data/logindata.json
 *
 * The token still lands mode 0600 (see `writeLoginDataAtomic`), so the volume is
 * no more readable than the package root was.
 *
 * WHY THIS IS A FUNCTION AND NOT A MODULE CONSTANT
 * ------------------------------------------------
 * `main.ts` calls `dotenv.config()` in its module body, and ESM evaluates every
 * import before the first body statement — so a module-level resolution reads
 * `process.env` *before* `.env` has been loaded and silently ignores a
 * `CARELINK_LOGINDATA_FILE` set there. Resolving on call reads the environment
 * the process actually has at the moment it uses the path, which is also the
 * only way `login` and `client` cannot disagree about it.
 */
export function resolveLoginDataFile(
  metaUrl: string,
  options: LoginDataPathOptions = {},
): string {
  const env = options.env ?? process.env;
  const override = (env[LOGINDATA_PATH_ENV] ?? '').trim();
  if (override === '') return siblingDataFile(metaUrl, 'logindata.json', options);
  // A relative override is resolved against the working directory, so it cannot
  // mean one path in one entrypoint and another somewhere else.
  return path.resolve(override);
}
