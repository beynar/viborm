export type Witness = readonly [string, string, string];

// Use one independent domain per compatible family. Credit only completed
// observations. A missing triple can leave every two-way projection intact.
export function missingCombinations(
  domains: readonly [readonly string[], readonly string[], readonly string[]],
  observed: readonly Witness[],
  critical: readonly Witness[]
): string[] {
  const missing: string[] = [];
  for (const [left, right] of [
    [0, 1],
    [0, 2],
    [1, 2],
  ] as const) {
    for (const a of domains[left]) {
      for (const b of domains[right]) {
        if (!observed.some((row) => row[left] === a && row[right] === b)) {
          missing.push(`${a} × ${b}`);
        }
      }
    }
  }
  for (const [a, b, c] of critical) {
    if (!observed.some(([x, y, z]) => x === a && y === b && z === c)) {
      missing.push(`${a} × ${b} × ${c}`);
    }
  }
  return missing;
}
