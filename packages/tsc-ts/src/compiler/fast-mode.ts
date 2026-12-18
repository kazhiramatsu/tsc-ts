// Opt-in `--fast` mode (`--fast` CLI flag or `TSC_TS_FAST=1`).
// Default mode (`isFastMode() === false`) preserves 100% exact upstream/tsgo behavior and diagnostics.
// Fast mode prioritizes wall-clock speed via dynamic scheduling with deterministic limit recovery,
// lower shared-statement/class-member thresholds with merged helper diagnostics, small-project
// checker caps, deferred `.d.ts` member binding, and fast checker caches.

/** Keep prewarming, worker admission and locality planning on the same budget. */
export function fastCheckerCap(checkedFiles: number): number {
  // Count the last partial group. Rounding down can leave a fifth or
  // sixth lane idle even with more than a hundred files ready to check.
  return Math.max(4, Math.ceil(checkedFiles / 24));
}

let fastMode = process.env.TSC_TS_FAST === '1';

export function isFastMode(): boolean {
  return fastMode;
}

export function setFastMode(value: boolean): void {
  fastMode = value;
}

/**
 * Checks whether CLI `args` explicitly enable or disable `--fast` (`true` / `false`),
 * or `undefined` when `--fast` is not passed on the command line.
 */
export function parseFastArg(args: readonly string[]): boolean | undefined {
  let result: boolean | undefined = undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    const lower = arg.toLowerCase();
    if (lower === '--fast' || lower === '-fast') {
      const next = i + 1 < args.length ? args[i + 1]!.toLowerCase() : undefined;
      if (next === 'false') {
        result = false;
        i++;
      } else if (next === 'true') {
        result = true;
        i++;
      } else {
        result = true;
      }
    }
  }
  return result;
}
