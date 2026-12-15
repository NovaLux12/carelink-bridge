import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const dockerfile = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../Dockerfile'),
  'utf8',
);

describe('Docker HEALTHCHECK headless mode', () => {
  const match = /HEALTHCHECK[\s\S]*?CMD node -e "([^"]+)"/.exec(dockerfile);
  const script = match?.[1] ?? '';

  it('does not treat the string "0" as a port', () => {
    // The documented headless mode is CARELINK_METRICS_PORT=0. The old
    // `process.env.CARELINK_METRICS_PORT || '8081'` treated '0' as truthy,
    // probed port 0 and left the container permanently unhealthy.
    expect(script).toBeTruthy();
    expect(script).toContain("p==='0'");
    expect(script).not.toContain("||'8081'");
  });

  it('exits 0 (healthy) when CARELINK_METRICS_PORT=0', () => {
    expect(script).toBeTruthy();
    const r = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, CARELINK_METRICS_PORT: '0' },
      timeout: 5000,
    });
    expect(r.status).toBe(0);
  });
});
