/** Line-oriented diff and three-way merge for template upgrade (no external diff library). */

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length === 0) return [];
  const parts = normalized.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function joinLines(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `${lines.join("\n")}\n`;
}

function lcs(a: string[], b: string[]): number[][] {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  return dp;
}

type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number };

function hunks(a: string[], b: string[]): Hunk[] {
  const dp = lcs(a, b);
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  let hA = -1;
  let hB = -1;
  const flush = () => {
    if (hA >= 0) {
      out.push({ aStart: hA, aEnd: i, bStart: hB, bEnd: j });
      hA = -1;
      hB = -1;
    }
  };
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      flush();
      i++;
      j++;
      continue;
    }
    if (hA < 0) {
      hA = i;
      hB = j;
    }
    if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  flush();
  if (i < a.length || j < b.length) {
    out.push({ aStart: i, aEnd: a.length, bStart: j, bEnd: b.length });
  }
  return out.filter((h) => h.aStart < h.aEnd || h.bStart < h.bEnd);
}

export function formatUnifiedDiff(
  fromLabel: string,
  toLabel: string,
  fromPath: string,
  toPath: string,
  before: string,
  after: string,
): string {
  const a = splitLines(before);
  const b = splitLines(after);
  if (before === after) return "";
  const lines: string[] = [`--- ${fromPath}\t${fromLabel}`, `+++ ${toPath}\t${toLabel}`];
  for (const h of hunks(a, b)) {
    const aCount = Math.max(0, h.aEnd - h.aStart);
    const bCount = Math.max(0, h.bEnd - h.bStart);
    lines.push(`@@ -${h.aStart + 1},${aCount || 1} +${h.bStart + 1},${bCount || 1} @@`);
    for (let i = h.aStart; i < h.aEnd; i++) lines.push(`-${a[i]}`);
    for (let i = h.bStart; i < h.bEnd; i++) lines.push(`+${b[i]}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface ThreeWayMergeResult {
  merged: string;
  conflict: boolean;
}

/**
 * Three-way line merge: `base` is the common ancestor, `local` is on disk, `remote` is new upstream.
 */
export function threeWayMerge(base: string, local: string, remote: string): ThreeWayMergeResult {
  if (local === remote) return { merged: local, conflict: false };
  if (local === base) return { merged: remote, conflict: false };
  if (remote === base) return { merged: local, conflict: false };

  const b = splitLines(base);
  const l = splitLines(local);
  const r = splitLines(remote);
  const out: string[] = [];
  let conflict = false;
  let bi = 0;
  let li = 0;
  let ri = 0;

  while (bi < b.length || li < l.length || ri < r.length) {
    while (bi < b.length && li < l.length && ri < r.length && b[bi] === l[li] && b[bi] === r[ri]) {
      out.push(b[bi]!);
      bi++;
      li++;
      ri++;
    }

    if (bi >= b.length && li >= l.length && ri >= r.length) break;

    const localAt = li < l.length ? l[li] : undefined;
    const remoteAt = ri < r.length ? r[ri] : undefined;
    const baseAt = bi < b.length ? b[bi] : undefined;

    const localChanged = localAt !== baseAt;
    const remoteChanged = remoteAt !== baseAt;

    if (!localChanged && remoteChanged) {
      out.push(remoteAt!);
      if (baseAt !== undefined) bi++;
      li++;
      ri++;
      continue;
    }
    if (localChanged && !remoteChanged) {
      out.push(localAt!);
      if (baseAt !== undefined) bi++;
      li++;
      ri++;
      continue;
    }
    if (!localChanged && !remoteChanged) {
      if (localAt === remoteAt && localAt !== undefined) {
        out.push(localAt);
        bi++;
        li++;
        ri++;
        continue;
      }
      break;
    }

    // Both changed the same region
    if (localAt === remoteAt) {
      out.push(localAt!);
      bi++;
      li++;
      ri++;
      continue;
    }

    conflict = true;
    out.push("<<<<<<< local");
    while (li < l.length && (bi >= b.length || l[li] !== b[bi])) {
      out.push(l[li]!);
      li++;
    }
    out.push("=======");
    while (ri < r.length && (bi >= b.length || r[ri] !== b[ri])) {
      out.push(r[ri]!);
      ri++;
    }
    out.push(">>>>>>> SDD upstream");
    if (bi < b.length) bi++;
  }

  return { merged: joinLines(out), conflict };
}

export { splitLines, joinLines };
