/**
 * Requirement and acceptance ids in a spec. Kept additive so a later field
 * (for example confidence) can sit on the same record without changing ids.
 */

export type SpecItemKind = "requirement" | "acceptance";

export interface SpecItem {
  id: string;
  kind: SpecItemKind;
  text: string;
  file: string;
  /** Requirement ids this acceptance case covers, when the spec names them. */
  covers: string[];
}

const ID_TOKEN = /\b((?:R|AC)-\d+)\b/g;
const DECLARED_ID = /^(R|AC)-\d+$/;

export function isRequirementId(id: string): boolean {
  return /^R-\d+$/.test(id);
}

export function isAcceptanceId(id: string): boolean {
  return /^AC-\d+$/.test(id);
}

export function isSpecItemId(id: string): boolean {
  return DECLARED_ID.test(id);
}

export function specItemKind(id: string): SpecItemKind | null {
  if (isRequirementId(id)) return "requirement";
  if (isAcceptanceId(id)) return "acceptance";
  return null;
}

/** Ids named anywhere in text, in first-seen order. */
export function extractSpecItemIds(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(ID_TOKEN)) {
    const id = match[1] ?? "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    found.push(id);
  }
  return found;
}

function isPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed === "-" || trimmed === "—" || trimmed === "–" || trimmed === "…") return true;
  return false;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s/g, "")));
}

function coversFrom(text: string, selfId: string): string[] {
  return extractSpecItemIds(text).filter((id) => id !== selfId && isRequirementId(id));
}

function pushItem(
  items: SpecItem[],
  seen: Set<string>,
  file: string,
  id: string,
  text: string,
  extra = "",
): void {
  const kind = specItemKind(id);
  if (!kind || seen.has(id) || isPlaceholder(text)) return;
  seen.add(id);
  items.push({
    id,
    kind,
    text: text.trim(),
    file,
    covers: kind === "acceptance" ? coversFrom(`${text} ${extra}`, id) : [],
  });
}

/**
 * Declared ids in one spec file. A table row, heading, list item, or `id:` line
 * whose first token is `R-<n>` or `AC-<n>` declares that id. Empty placeholder
 * rows from a template are ignored. Other mentions of an id are not declarations.
 */
export function parseSpecItems(text: string, file: string): SpecItem[] {
  const items: SpecItem[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.includes("|") && index + 1 < lines.length && isTableDivider(lines[index + 1] ?? "")) {
      const headers = splitTableRow(line).map((header) => header.toLowerCase());
      const idCol = headers.findIndex((header) => header === "id" || header === "#");
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|")) {
        const cells = splitTableRow(lines[index] ?? "");
        const idCell = (idCol >= 0 ? cells[idCol] : cells[0]) ?? "";
        const id = idCell.replace(/^\*+|\*+$/g, "").trim();
        if (isSpecItemId(id)) {
          const rest = cells.filter((_, cellIndex) => cellIndex !== (idCol >= 0 ? idCol : 0));
          const textCell = rest.find((cell) => !isPlaceholder(cell) && !isSpecItemId(cell)) ?? "";
          pushItem(items, seen, file, id, textCell, rest.join(" "));
        }
        index++;
      }
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const body = (heading[2] ?? "").trim();
      const match = /^((?:R|AC)-\d+)\b[:.\s-]*(.*)$/.exec(body);
      if (match) pushItem(items, seen, file, match[1] ?? "", match[2] ?? "");
      index++;
      continue;
    }

    const listed = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (listed) {
      const body = (listed[1] ?? "").replace(/^\[[ xX]\]\s*/, "").trim();
      const match = /^(?:\*\*)?((?:R|AC)-\d+)(?:\*\*)?\b[:.\s-]*(.*)$/.exec(body);
      if (match) pushItem(items, seen, file, match[1] ?? "", match[2] ?? "");
      index++;
      continue;
    }

    const bare = /^((?:R|AC)-\d+)\b[:.\s-]+(.+)$/.exec(line.trim());
    if (bare) {
      pushItem(items, seen, file, bare[1] ?? "", bare[2] ?? "");
      index++;
      continue;
    }

    const labeled = /^\s*id:\s*((?:R|AC)-\d+)\s*$/i.exec(line);
    if (labeled) {
      const id = labeled[1] ?? "";
      let textLine = "";
      for (let look = index + 1; look < lines.length; look++) {
        const next = (lines[look] ?? "").trim();
        if (!next) continue;
        const field = /^(?:requirement|scenario|case|text|question):\s*(.*)$/i.exec(next);
        textLine = field ? (field[1] ?? "") : next;
        break;
      }
      pushItem(items, seen, file, id, textLine);
      index++;
      continue;
    }

    index++;
  }

  return items;
}
