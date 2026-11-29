/**
 * Type declarations for `scripts/link-status.mjs`, which is plain ESM because
 * the link checker runs under `node` directly (no build step) and is not part
 * of the compiled `src/` tree.
 */

export type LinkVerdict = 'ok' | 'broken' | 'unverified';

export declare const TRANSIENT_STATUS: ReadonlySet<number>;
export declare const RETRY_STATUSES: ReadonlySet<number>;
export declare const RETRY_DELAYS_MS: readonly number[];
export declare const DEFINITIVE_LINK_FAILURES: ReadonlySet<number>;

export declare function classifyStatus(status: unknown): LinkVerdict;
