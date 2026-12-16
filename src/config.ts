import type { Config } from './types/config.js';

function readEnv(key: string, defaultVal?: string): string | boolean | null | undefined {
  let val: string | undefined = configuredEnvRaw(process.env, key);

  if (val === 'true') return true as unknown as string;
  if (val === 'false') return false as unknown as string;
  if (val === 'null') return null;

  return val !== undefined ? val : defaultVal;
}

/**
 * Raw configured value in every spelling loadConfig() accepts: the key, its
 * lowercase, and Azure's `CUSTOMCONNSTR_` variants. Exported so doctor's
 * checkConfig() reads the SAME sources the daemon does and cannot call a
 * running config "missing".
 */
export function configuredEnvRaw(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return (
    env[key] ||
    env[key.toLowerCase()] ||
    env['CUSTOMCONNSTR_' + key] ||
    env['CUSTOMCONNSTR_' + key.toLowerCase()]
  );
}

function readEnvString(key: string, defaultVal?: string): string | undefined {
  const val = readEnv(key, defaultVal);
  if (val === null || val === undefined) return defaultVal;
  return String(val);
}

function readEnvBool(key: string, defaultVal: boolean): boolean {
  const val = readEnv(key);
  if (val === true || val === false) return val as unknown as boolean;
  if (val === undefined || val === null) return defaultVal;
  return Boolean(val);
}

function readEnvInt(key: string, defaultVal: number, min: number, max?: number): number {
  const val = readEnvString(key);
  if (val === undefined) return defaultVal;
  const trimmed = val.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${key}: expected a whole number (no suffix/decimals), got ${JSON.stringify(val)}`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    const bound = max !== undefined ? `between ${min} and ${max}` : `at least ${min}`;
    throw new Error(`Invalid ${key}: must be ${bound}, got ${JSON.stringify(val)}`);
  }
  return parsed;
}

export function loadConfig(): Config {
  const username = readEnvString('CARELINK_USERNAME');
  const password = readEnvString('CARELINK_PASSWORD');
  const nsSecret = readEnvString('API_SECRET');

  if (!username) throw new Error('Missing CARELINK_USERNAME');
  if (!password) throw new Error('Missing CARELINK_PASSWORD');
  if (!nsSecret) throw new Error('Missing API_SECRET');

  const defaultIntervalSeconds = 300;
  const defaultStaleThresholdMinutes = 15;

  const rawLogFormat = readEnvString('LOG_FORMAT', 'pretty')!;
  const logFormat = rawLogFormat === 'json' ? 'json' : 'pretty';

  return {
    username,
    password,
    nsHost: readEnvString('WEBSITE_HOSTNAME'),
    nsBaseUrl: readEnvString('NS'),
    nsSecret,
    // Any positive whole number is allowed: the live deployment uses 20 s
    // (a deliberate short interval), so only zero/negative/typo values fail.
    interval: readEnvInt('CARELINK_INTERVAL', defaultIntervalSeconds, 1) * 1000,
    // 288 = a full 24 h of 5-minute readings, i.e. CareLink's entire rolling
    // window. The limit is applied as a SLICE before the recency filter exists
    // (transform/index.ts), so anything it discards is unrecoverable — a low
    // value silently caps the bridge to the newest few hours after any outage.
    //
    // It defaulted to 24 (2 h) while the live deployment sets 288 explicitly.
    // That made a fresh deploy — or a restored backup that lost `.env` — quietly
    // drop 22 of every 24 hours the source had offered (#247).
    sgvLimit: readEnvInt('CARELINK_SGV_LIMIT', 288, 1),
    verbose: !readEnvBool('CARELINK_QUIET', true),
    logFormat,
    patientId: readEnvString('CARELINK_PATIENT'),
    countryCode: readEnvString('MMCONNECT_COUNTRYCODE', 'gb')!,
    language: readEnvString('MMCONNECT_LANGCODE', 'en')!,
    staleThresholdMs: readEnvInt('CARELINK_STALE_THRESHOLD_MINUTES', defaultStaleThresholdMinutes, 1) * 60 * 1000,
    staleWebhookUrl: readEnvString('STALE_WEBHOOK_URL'),
    stateFile: readEnvString('CARELINK_STATE_FILE'),
    circuitThreshold: readEnvInt('CARELINK_CIRCUIT_THRESHOLD', 5, 1),
    circuitCooldownMs: readEnvInt('CARELINK_CIRCUIT_COOLDOWN_S', 60, 1) * 1000,
    metricsPort: readEnvInt('CARELINK_METRICS_PORT', 0, 0, 65535),
  };
}
