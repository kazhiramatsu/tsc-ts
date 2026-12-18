// Opt-in `--fast` mode (`--fast` CLI flag or `TSC_TS_FAST=1`).
// Default mode (`isFastMode() === false`) preserves 100% exact upstream/tsgo behavior and diagnostics.
// Fast mode prioritizes wall-clock speed via dynamic scheduling (no TS5115 recheck/freeze),
// lower shared-statement/class-member thresholds with merged helper diagnostics, small-project
// checker caps, lazy `.d.ts` member parsing, and fast checker caches.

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
