/**
 * The time a "stays linear" test allows its input.
 *
 * Each of those tests feeds a hostile input sized so that the quadratic
 * behaviour it guards against takes tens of seconds, and the linear one a few
 * milliseconds. The bound only has to sit between the two. Written next to the
 * milliseconds (100, 200, 500), it also failed on a machine that was merely
 * busy — a laptop running other builds, a shared CI runner — and a red suite
 * that passes when rerun teaches people to rerun. Five seconds is still far
 * under every regression these inputs were built to show.
 */
export const CPU_BUDGET_MS = 5_000;

/**
 * How many times longer `work` takes on an input four times as big: about 4
 * where the time is linear, about 16 where it is quadratic. Compared with
 * itself, so a slow or a busy machine moves both sides; the best of three runs
 * each, because what disturbs a run only ever makes it longer. The base is
 * counted as one millisecond at least: below that the clock says nothing, so
 * `size` must be one the quadratic version is clearly slow at.
 */
export function growth(work: (size: number) => void, size: number): number {
  const best = (n: number) => {
    let ms = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      work(n);
      ms = Math.min(ms, performance.now() - from);
    }
    return ms;
  };
  work(size); // compiled before it is timed
  return best(size * 4) / Math.max(1, best(size));
}
/** Between the two, with room on both sides. */
export const LINEAR_GROWTH = 9;
