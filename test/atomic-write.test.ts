import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LoginData } from '../src/types/carelink.js';
import {
  writeLoginDataAtomic,
  tightenLoginDataIfLoose,
  loadLoginData,
} from '../src/carelink/token.js';
import { savePersistentState, loadPersistentState } from '../src/persistent-state.js';

// tightenLoginDataIfLoose early-returns on win32 (default ACL is user-only
// there) and mode 0o600 has no portable meaning. Gate the POSIX-specific
// assertions so the suite stays green on every platform while still proving
// the world-readable-window fix on Linux where it matters.
const isPosix = process.platform !== 'win32';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-atomic-'));
}

function loginDataFixture(overrides?: Partial<LoginData>): LoginData {
  return {
    access_token: 'header.payload.sig',
    refresh_token: 'refresh-token-value',
    client_id: 'client-abc',
    token_url: 'https://example.com/oauth/token',
    scope: 'openid profile',
    audience: 'carepartner.patient.us',
    ...overrides,
  };
}

describe('writeLoginDataAtomic', () => {
  let dir: string;
  let filePath: string;
  let tmpPath: string;

  beforeEach(() => {
    dir = tmpDir();
    filePath = path.join(dir, 'logindata.json');
    tmpPath = filePath + '.tmp';
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.runIf(isPosix)('writes the destination file with valid JSON and 0o600 mode', () => {
    const data = loginDataFixture({ access_token: 'a.b.c' });
    writeLoginDataAtomic(filePath, data);

    // tmp consumed by rename
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(true);

    const stat = fs.statSync(filePath);
    expect(stat.mode & 0o777).toBe(0o600);

    const written = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    expect(written.access_token).toBe('a.b.c');
    expect(written.refresh_token).toBe('refresh-token-value');
  });

  it.runIf(isPosix)('creates the temp file with mode 0o600 BEFORE the rename', () => {
    // The point of using O_CREAT|O_EXCL with mode 0o600 (rather than
    // writeFileSync + chmod) is that the world-readable window between create
    // and chmod is closed. Intercept the rename to capture the temp file's
    // mode in-flight, before rename consumes it.
    let capturedMode: number | null = null;
    const originalRename = fs.renameSync;
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = (
      src: fs.PathLike,
      _dst: fs.PathLike,
    ) => {
      const stat = fs.statSync(src);
      capturedMode = stat.mode & 0o777;
      originalRename(src, filePath);
    };

    try {
      writeLoginDataAtomic(filePath, loginDataFixture());
    } finally {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
    }

    expect(capturedMode).not.toBeNull();
    expect(capturedMode).toBe(0o600);

    // POSIX rename preserves the source inode's mode — the destination is
    // also 0o600.
    const destMode = fs.statSync(filePath).mode & 0o777;
    expect(destMode).toBe(0o600);
  });

  it.runIf(isPosix)('recovers when a stale .tmp sidecar is left from a previous crash', () => {
    // Simulate a previous crash that left a sidecar on disk.
    fs.writeFileSync(tmpPath, 'garbage-from-a-crash');

    // A second call must not error with EEXIST and must overwrite the sidecar.
    writeLoginDataAtomic(filePath, loginDataFixture({ access_token: 'fresh.1.2' }));

    expect(fs.existsSync(tmpPath)).toBe(false);
    const written = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    expect(written.access_token).toBe('fresh.1.2');
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('does not follow a symlink — refuses to tighten', () => {
    // Refuses to chmod a symlink target (lstat sees the symlink itself, not
    // the destination); on Windows, tightenLoginDataIfLoose is a no-op so this
    // test passes trivially — safe to leave running on every platform.
    const target = path.join(dir, 'logindata.json');
    fs.writeFileSync(target, 'placeholder');
    const symlink = path.join(dir, 'logindata-symlink.json');
    try {
      fs.symlinkSync(target, symlink);
    } catch {
      // Some CI environments disallow symlinks; skip silently.
      return;
    }

    tightenLoginDataIfLoose(symlink);

    // The target's mode must NOT have been changed via the symlink path —
    // lstat on the symlink itself tells us nothing about the target.
    const targetStat = fs.statSync(target);
    expect(targetStat.mode & 0o777).not.toBe(0o600);
  });

  it.runIf(isPosix)('loadLoginData tightens a pre-existing loose file as part of the read path', () => {
    // Upgrade-path scenario: pre-existing logindata.json was written by an
    // older version of the bridge under a 022 umask → 0644. Reading it must
    // tighten it in-place.
    fs.writeFileSync(filePath, JSON.stringify(loginDataFixture(), null, 4), { mode: 0o644 });

    expect(fs.statSync(filePath).mode & 0o777).toBe(0o644);

    const loaded = loadLoginData(filePath);

    expect(loaded).not.toBeNull();
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('loadLoginData leaves a missing file alone (tighten-on-read is a no-op there)', () => {
    expect(fs.existsSync(filePath)).toBe(false);
    const loaded = loadLoginData(filePath);
    expect(loaded).toBeNull();
    expect(fs.existsSync(filePath)).toBe(false);
  });
});

describe('atomic write uses platform open flags, not hardcoded octals', () => {
  /**
   * The bug this guards: `writeLoginDataAtomic` used to declare
   * `O_CREAT = 0o100`, `O_EXCL = 0o200` — the LINUX numeric values — with a
   * comment claiming Node exposes no constants export for them. It does:
   * `fs.constants`. On macOS `O_CREAT` is 512 (0o1000) and `O_EXCL` is 2048
   * (0o4000), so the Linux bitmask gave `open` no valid create flag and it
   * returned ENOENT against a writable directory.
   *
   * Found in the field: the whole OAuth login succeeded, real tokens came back,
   * and the save died with an ENOENT that reads like a permissions problem.
   * Every existing test passed on Linux, because there the hardcoded values are
   * correct — which is precisely why this needs an explicit assertion rather
   * than relying on the happy path.
   */
  it('the constants the module relies on differ from the old hardcoded octals on some platforms', () => {
    const { O_CREAT, O_EXCL, O_WRONLY } = fs.constants;

    // The invariant: whatever platform this runs on, fs.constants must be the
    // source of truth. Assert they are the documented POSIX-ish flags and not
    // accidental zeros (a zero O_CREAT would silently turn O_EXCL into a plain
    // open and lose the exclusivity guarantee).
    expect(O_CREAT).toBeGreaterThan(0);
    expect(O_WRONLY).toBeGreaterThan(0);
    expect(O_EXCL).toBeGreaterThan(0);

    // And that the module actually works on THIS platform with them — the
    // regression assertion. This is the line that fails on macOS with the old
    // code and passes with the fix.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-flags-'));
    const target = path.join(dir, 'logindata.json');
    expect(() => writeLoginDataAtomic(target, loginDataFixture())).not.toThrow();
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it('records what this platform reports, so a cross-platform failure is diagnosable', () => {
    // Not an assertion about specific numbers — a fingerprint. When this test
    // fails on a new platform, the diff shows which constant moved.
    const { O_CREAT, O_WRONLY, O_EXCL } = fs.constants;
    console.log(
      `[atomic-write] ${process.platform}: O_CREAT=${O_CREAT} O_WRONLY=${O_WRONLY} O_EXCL=${O_EXCL}`,
    );
    // Deliberately NO regex over the string above.
    //
    // This used to assert `fingerprint` matched
    // /^[a-z0-9]+: O_CREAT=\d+ O_WRONLY=\d+ O_EXCL=\d+$/ — over a string the
    // test had just built from `fs.constants` with template literals. It could
    // not fail on any platform: the platform name is `[a-z0-9]+` by
    // construction and every `\d+` was formatting an integer that `fs.constants`
    // always supplies. It read like a cross-platform guard and was a tautology.
    //
    // The real guard is the source-text check below, which is the only thing
    // that can fail on the regression this whole file exists for: someone
    // reintroducing `const O_CREAT = 0o100`.
    expect(O_CREAT).toBeGreaterThan(0);
    expect(O_WRONLY).toBeGreaterThan(0);
    expect(O_EXCL).toBeGreaterThan(0);
  });
});

/**
 * SOURCE-TEXT guard for the hardcoded-octal regression.
 *
 * WHY A TEXT SCAN AND NOT A BEHAVIOUR TEST
 * ----------------------------------------
 * Every behavioural test in this file passes on Linux with the bug present,
 * because 0o100 / 0o200 ARE the Linux values — that is how the bug shipped. The
 * only test that could fail is one running on macOS, and that is one job, on
 * tags, on capacity-constrained runners. A structural guard runs everywhere and
 * fails on the REGRESSION PATTERN itself: the module must take the flags from
 * `fs.constants` and must not declare its own numeric copy.
 *
 * Same technique, same rationale as `test/data-path-guard.test.ts`: when the
 * defect is "a new/edited call site stops using the correct source", no unit
 * test on the correct code path can see it. Comments are stripped first,
 * because the fix's own WHY comment quotes the old octals — a naive scan would
 * find the explanation and call it a regression.
 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function readCode(rel: string): string {
  return fs
    .readFileSync(path.join(SRC, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('atomic write flags come from fs.constants, not a hardcoded copy', () => {
  // Both atomic writers carried the same bug independently; both must be
  // covered, because the macOS job only runs this file and only `token.ts` was
  // exercised by it.
  const writers = ['carelink/token.ts', 'persistent-state.ts'];

  it('found the writers to scan (the guard is not vacuous)', () => {
    for (const rel of writers) {
      expect(fs.existsSync(path.join(SRC, rel)), `${rel} moved — update this guard`).toBe(true);
    }
  });

  for (const rel of writers) {
    describe(rel, () => {
      it('destructures the three create flags from fs.constants', () => {
        expect(readCode(rel)).toMatch(
          /const\s*\{\s*O_CREAT\s*,\s*O_WRONLY\s*,\s*O_EXCL\s*\}\s*=\s*fs\.constants\s*;/,
        );
      });

      it('opens the temp file with those names (the constants are actually used)', () => {
        // Destructuring without using the names would be a dead import; the
        // flags must reach `openSync`.
        expect(readCode(rel)).toMatch(
          /openSync\([^)]*O_CREAT\s*\|\s*O_WRONLY\s*\|\s*O_EXCL/,
        );
      });

      it('declares no local numeric copy of a create flag', () => {
        // The exact pre-fix shape: `const O_CREAT = 0o100;`.
        expect(readCode(rel)).not.toMatch(
          /\b(?:const|let|var)\s+(?:O_CREAT|O_WRONLY|O_EXCL|O_TRUNC)\s*(?::\s*\w+\s*)?=/,
        );
      });

      it('passes no bare numeric literal as an open flag', () => {
        // The other way to regress: inlining the number at the call site,
        // `openSync(tmp, 0o100 | 0o1 | 0o200, ...)`.
        expect(readCode(rel)).not.toMatch(/openSync\([^)]*,\s*0o?[0-9]/);
      });
    });
  }
});

/**
 * The SECOND atomic write, and the one the macOS job did not cover.
 *
 * `savePersistentState()` carried the same hardcoded Linux octals as
 * `writeLoginDataAtomic()`. The macOS CI job runs exactly one test file
 * (`test/atomic-write.test.ts`), which exercised only the token path — so the
 * job that exists to catch this class could not see the instance that mattered
 * most: `state.json` holds consecutive-failure count, circuit-open time and
 * last-success timestamp, i.e. the exact state that has to survive a restart.
 * On macOS `savePersistentState()` wrote nothing, silently, so every restart
 * reset the circuit breaker.
 *
 * Kept in this file on purpose: this is the file the macOS job runs, so a
 * regression here is caught on the platform where the bug is visible.
 */
describe('savePersistentState (the second atomic write)', () => {
  it('writes and reads back on this platform', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-state-'));
    const target = path.join(dir, 'state.json');
    const state = {
      version: 1,
      lastSuccessTimestamp: 1_700_000_000_000,
      consecutiveFailures: 3,
      circuitOpenUntil: 0,
      lastRefreshTokenUse: null,
      nextScheduledRefresh: null,
    };
    expect(() => savePersistentState(target, state)).not.toThrow();
    expect(fs.existsSync(target)).toBe(true);
    // Read it back through the real loader, not by parsing the JSON here: a
    // file that writes but does not load is not "persisted".
    const loaded = loadPersistentState(target);
    expect(loaded.consecutiveFailures).toBe(3);
    expect(loaded.lastSuccessTimestamp).toBe(1_700_000_000_000);
    if (isPosix) {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it('survives a stale temp file left by a crashed write', () => {
    // This is what the `unlinkSync(tmpPath)` before the open is FOR, and it is
    // not the same thing as "a second save works" — the normal path renames the
    // temp file away, so two consecutive saves never meet one.
    //
    // A crash between `openSync` and `renameSync` leaves `state.json.tmp`
    // behind. The next save opens that same path with O_CREAT|O_EXCL, which
    // fails EEXIST unless it is removed first — so without the unlink, one
    // killed process stops the bridge persisting state forever, silently,
    // because persistState() swallows the error.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-state2-'));
    const target = path.join(dir, 'state.json');
    const base = {
      version: 1, lastSuccessTimestamp: null, consecutiveFailures: 0,
      circuitOpenUntil: 0, lastRefreshTokenUse: null, nextScheduledRefresh: null,
    };
    // Simulate the interrupted write.
    fs.writeFileSync(target + '.tmp', '{"truncated":', { mode: 0o600 });

    expect(() => savePersistentState(target, { ...base, consecutiveFailures: 7 })).not.toThrow();
    expect(loadPersistentState(target).consecutiveFailures).toBe(7);
    // And the temp file is gone, so the NEXT save is not affected either.
    expect(fs.existsSync(target + '.tmp')).toBe(false);
  });
});
