const PREFERRED_CASE_IDS = ["satoshi-2026-12-05", "nvidia-2026-11-23", "btc-control-2026-12-04"];

/** Satoshi, then the NVIDIA recovery, then the BTC negative control. Unknown cases follow. */
export function orderReplayCases<T extends { id: string }>(cases: readonly T[]): T[] {
  return [...cases].sort((a, b) => {
    const left = PREFERRED_CASE_IDS.indexOf(a.id);
    const right = PREFERRED_CASE_IDS.indexOf(b.id);
    const rankA = left === -1 ? PREFERRED_CASE_IDS.length : left;
    const rankB = right === -1 ? PREFERRED_CASE_IDS.length : right;
    if (rankA !== rankB) return rankA - rankB;
    return a.id.localeCompare(b.id);
  });
}
