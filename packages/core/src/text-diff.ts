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

function coalesceHunks(list: Hunk[]): Hunk[] {
  const filtered = list.filter((h) => h.aStart < h.aEnd || h.bStart < h.bEnd);
  if (filtered.length === 0) return [];
  const out: Hunk[] = [filtered[0]!];
  for (let k = 1; k < filtered.length; k++) {
    const prev = out[out.length - 1]!;
    const cur = filtered[k]!;
    if (prev.aEnd === cur.aStart && prev.bEnd === cur.bStart) {
      out[out.length - 1] = {
        aStart: prev.aStart,
        aEnd: cur.aEnd,
        bStart: prev.bStart,
        bEnd: cur.bEnd,
      };
    } else {
      out.push(cur);
    }
  }
  return out;
}

function hunks(a: string[], b: string[]): Hunk[] {
  const dp = lcs(a, b);
  type Op = { aStart: number; aEnd: number; bStart: number; bEnd: number };
  const raw: Op[] = [];
  let i = 0;
  let j = 0;
  let startA = -1;
  let startB = -1;
  const flush = () => {
    if (startA >= 0) {
      raw.push({ aStart: startA, aEnd: i, bStart: startB, bEnd: j });
      startA = -1;
      startB = -1;
    }
  };
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      flush();
      i++;
      j++;
      continue;
    }
    if (startA < 0) {
      startA = i;
      startB = j;
    }
    if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  flush();
  if (i < a.length) {
    raw.push({ aStart: i, aEnd: a.length, bStart: j, bEnd: j });
  }
  if (j < b.length) {
    raw.push({ aStart: a.length, aEnd: a.length, bStart: j, bEnd: b.length });
  }
  return coalesceHunks(raw);
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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
    const aOld = aCount === 0 ? 0 : aCount;
    const bNew = bCount === 0 ? 0 : bCount;
    lines.push(`@@ -${h.aStart + 1},${aOld} +${h.bStart + 1},${bNew} @@`);
    for (let i = h.aStart; i < h.aEnd; i++) lines.push(`-${a[i]}`);
    for (let i = h.bStart; i < h.bEnd; i++) lines.push(`+${b[i]}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface ThreeWayMergeResult {
  merged: string;
  conflict: boolean;
}

const CONFLICT_MARKER_RE = /^<<<<<<< |^=======\s*$|^>>>>>>> /m;

/** True when the body still has an unresolved three-way merge conflict. */
export function hasMergeConflictMarkers(text: string): boolean {
  return CONFLICT_MARKER_RE.test(text);
}

function shouldAbsorbHunk(h: Hunk, regionStart: number, regionEnd: number): boolean {
  if (regionEnd === regionStart && h.aStart === regionStart) return true;
  if (h.aStart === h.aEnd) {
    return h.aStart >= regionStart && h.aStart < regionEnd;
  }
  return h.aStart < regionEnd && h.aEnd > regionStart;
}

function absorbEditRegion(
  regionStart: number,
  lh: Hunk[],
  rh: Hunk[],
  li: number,
  ri: number,
): { end: number; lTake: number; rTake: number } {
  let end = regionStart;
  let lTake = 0;
  let rTake = 0;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = li; i < lh.length; i++) {
      const h = lh[i]!;
      if (shouldAbsorbHunk(h, regionStart, end)) {
        const newTake = i - li + 1;
        const hEnd = h.aStart === h.aEnd ? h.aStart + 1 : h.aEnd;
        const nextEnd = Math.max(end, hEnd);
        if (newTake > lTake || nextEnd > end) {
          end = nextEnd;
          lTake = Math.max(lTake, newTake);
          changed = true;
        }
      }
    }
    for (let i = ri; i < rh.length; i++) {
      const h = rh[i]!;
      if (shouldAbsorbHunk(h, regionStart, end)) {
        const newTake = i - ri + 1;
        const hEnd = h.aStart === h.aEnd ? h.aStart + 1 : h.aEnd;
        const nextEnd = Math.max(end, hEnd);
        if (newTake > rTake || nextEnd > end) {
          end = nextEnd;
          rTake = Math.max(rTake, newTake);
          changed = true;
        }
      }
    }
  }
  return { end, lTake, rTake };
}

/** Build one side's lines for base `[regionStart, regionEnd)` after applying absorbed hunks. */
function materializeRegion(
  base: string[],
  side: string[],
  sideHunks: Hunk[],
  regionStart: number,
  regionEnd: number,
): string[] {
  const result: string[] = [];
  let bi = regionStart;
  for (const h of sideHunks) {
    while (bi < h.aStart) {
      result.push(base[bi]!);
      bi++;
    }
    result.push(...side.slice(h.bStart, h.bEnd));
    if (h.aEnd > h.aStart) bi = h.aEnd;
  }
  while (bi < regionEnd) {
    if (bi < base.length) result.push(base[bi]!);
    bi++;
  }
  return result;
}

/**
 * Three-way line merge: `base` is the common ancestor, `local` is on disk, `remote` is new upstream.
 * Uses base-anchored hunks from {@link hunks}; overlapping hunks share one expanded conflict region.
 */
export function threeWayMerge(base: string, local: string, remote: string): ThreeWayMergeResult {
  if (local === remote) return { merged: local, conflict: false };
  if (local === base) return { merged: remote, conflict: false };
  if (remote === base) return { merged: local, conflict: false };

  const b = splitLines(base);
  const l = splitLines(local);
  const r = splitLines(remote);
  const lh = hunks(b, l);
  const rh = hunks(b, r);
  const out: string[] = [];
  let conflict = false;
  let bi = 0;
  let li = 0;
  let ri = 0;
  const eof = b.length;
  while (li < lh.length || ri < rh.length || bi < eof) {
    while (
      li < lh.length &&
      lh[li]!.aEnd < bi &&
      !(lh[li]!.aStart === lh[li]!.aEnd && lh[li]!.aStart === bi)
    )
      li++;
    while (
      ri < rh.length &&
      rh[ri]!.aEnd < bi &&
      !(rh[ri]!.aStart === rh[ri]!.aEnd && rh[ri]!.aStart === bi)
    )
      ri++;

    const lAt = li < lh.length ? lh[li]!.aStart : Number.POSITIVE_INFINITY;
    const rAt = ri < rh.length ? rh[ri]!.aStart : Number.POSITIVE_INFINITY;
    const nextEdit = Math.min(lAt, rAt);

    while (bi < nextEdit && bi < eof) {
      out.push(b[bi]!);
      bi++;
    }

    if (bi >= eof && li >= lh.length && ri >= rh.length) break;
    if (nextEdit > bi && Number.isFinite(nextEdit)) continue;
    if (!Number.isFinite(nextEdit) && bi >= eof) break;

    const regionStart = bi;
    const { end, lTake, rTake } = absorbEditRegion(regionStart, lh, rh, li, ri);
    const localHunks = lh.slice(li, li + lTake);
    const remoteHunks = rh.slice(ri, ri + rTake);

    if (localHunks.length === 0 && remoteHunks.length === 0) {
      if (bi < eof) {
        out.push(b[bi]!);
        bi++;
      } else break;
      continue;
    }

    if (remoteHunks.length === 0) {
      out.push(...materializeRegion(b, l, localHunks, regionStart, end));
      li += lTake;
      bi = end;
      continue;
    }

    if (localHunks.length === 0) {
      out.push(...materializeRegion(b, r, remoteHunks, regionStart, end));
      ri += rTake;
      bi = end;
      continue;
    }

    const lPart = materializeRegion(b, l, localHunks, regionStart, end);
    const rPart = materializeRegion(b, r, remoteHunks, regionStart, end);
    if (linesEqual(lPart, rPart)) out.push(...lPart);
    else {
      conflict = true;
      out.push("<<<<<<< local", ...lPart, "=======", ...rPart, ">>>>>>> SDD upstream");
    }
    li += lTake;
    ri += rTake;
    bi = end;
  }

  return { merged: joinLines(out), conflict };
}

export { splitLines, joinLines, hunks };
