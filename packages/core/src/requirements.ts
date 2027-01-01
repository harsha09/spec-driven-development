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

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function isWordChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_"
  );
}

function skipSpaces(text: string, start = 0): number {
  let i = start;
  while (i < text.length && isSpace(text[i] ?? "")) i += 1;
  return i;
}

function stripStars(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "*") start += 1;
  while (end > start && text[end - 1] === "*") end -= 1;
  return text.slice(start, end);
}

function readDigits(text: string, start: number): number {
  let i = start;
  while (i < text.length && isAsciiDigit(text[i] ?? "")) i += 1;
  return i;
}

/** Read `R-<n>` or `AC-<n>` at `start`. Linear scan, no regex. */
function readIdAt(text: string, start: number): { id: string; end: number } | null {
  if (start > 0 && isWordChar(text[start - 1] ?? "")) return null;
  let prefix = 0;
  if (text.startsWith("AC-", start)) prefix = 3;
  else if (text.startsWith("R-", start)) prefix = 2;
  else return null;
  const digitsEnd = readDigits(text, start + prefix);
  if (digitsEnd === start + prefix) return null;
  if (digitsEnd < text.length && isWordChar(text[digitsEnd] ?? "")) return null;
  return { id: text.slice(start, digitsEnd), end: digitsEnd };
}

function skipIdSeparators(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === ":" || ch === "." || ch === "-" || isSpace(ch)) i += 1;
    else break;
  }
  return i;
}

function headingBody(line: string): string | null {
  if (!line.startsWith("#")) return null;
  let i = 0;
  while (i < line.length && i < 6 && line[i] === "#") i += 1;
  if (i === 0 || (i < line.length && line[i] === "#")) return null;
  if (i >= line.length || !isSpace(line[i] ?? "")) return null;
  const body = line.slice(skipSpaces(line, i)).trim();
  return body.length > 0 ? body : null;
}

function listBody(line: string): string | null {
  let i = skipSpaces(line);
  if (i >= line.length) return null;
  const ch = line[i] ?? "";
  if (ch === "-" || ch === "*") {
    i += 1;
    if (i >= line.length || !isSpace(line[i] ?? "")) return null;
    return line.slice(skipSpaces(line, i));
  }
  const digitsEnd = readDigits(line, i);
  if (digitsEnd === i) return null;
  const mark = line[digitsEnd] ?? "";
  if (mark !== "." && mark !== ")") return null;
  i = digitsEnd + 1;
  if (i >= line.length || !isSpace(line[i] ?? "")) return null;
  return line.slice(skipSpaces(line, i));
}

function stripCheckbox(body: string): string {
  if (body.length < 3 || body[0] !== "[" || body[2] !== "]") return body;
  const mark = body[1] ?? "";
  if (mark !== " " && mark !== "x" && mark !== "X") return body;
  return body.slice(skipSpaces(body, 3));
}

function declaredIdAndText(raw: string): { id: string; text: string } | null {
  let body = raw.trim();
  let lead = 0;
  while (lead < body.length && body[lead] === "*") lead += 1;
  body = body.slice(lead);
  const found = readIdAt(body, 0);
  if (!found) return null;
  let rest = body.slice(found.end);
  let trail = 0;
  while (trail < rest.length && rest[trail] === "*") trail += 1;
  rest = rest.slice(trail);
  const textStart = skipIdSeparators(rest, 0);
  return { id: found.id, text: rest.slice(textStart).trim() };
}

function labeledId(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 4 || trimmed.slice(0, 3).toLowerCase() !== "id:") return null;
  const id = trimmed.slice(3).trim();
  return isSpecItemId(id) ? id : null;
}

function fieldValue(line: string): string | null {
  const trimmed = line.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const key = trimmed.slice(0, colon).trim().toLowerCase();
  if (
    key !== "requirement" &&
    key !== "scenario" &&
    key !== "case" &&
    key !== "text" &&
    key !== "question"
  ) {
    return null;
  }
  return trimmed.slice(colon + 1).trim();
}

function isDividerCell(cell: string): boolean {
  let i = 0;
  if (cell[i] === ":") i += 1;
  const dashStart = i;
  while (i < cell.length && cell[i] === "-") i += 1;
  if (i - dashStart < 3) return false;
  if (cell[i] === ":") i += 1;
  return i === cell.length;
}

export function isRequirementId(id: string): boolean {
  if (!id.startsWith("R-") || id.length < 3) return false;
  return readDigits(id, 2) === id.length;
}

export function isAcceptanceId(id: string): boolean {
  if (!id.startsWith("AC-") || id.length < 4) return false;
  return readDigits(id, 3) === id.length;
}

export function isSpecItemId(id: string): boolean {
  return isRequirementId(id) || isAcceptanceId(id);
}

export function specItemKind(id: string): SpecItemKind | null {
  if (isRequirementId(id)) return "requirement";
  if (isAcceptanceId(id)) return "acceptance";
  return null;
}

/** Ids named anywhere in text, in first-seen order. Linear scan, no regex. */
export function extractSpecItemIds(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    const hit = readIdAt(text, i);
    if (!hit) continue;
    if (!seen.has(hit.id)) {
      seen.add(hit.id);
      found.push(hit.id);
    }
    i = hit.end - 1;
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
  return (
    cells.length > 0 &&
    cells.every((cell) => isDividerCell(cell.replaceAll(" ", "").replaceAll("\t", "")))
  );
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
        const id = stripStars(idCell).trim();
        if (isSpecItemId(id)) {
          const rest = cells.filter((_, cellIndex) => cellIndex !== (idCol >= 0 ? idCol : 0));
          const textCell = rest.find((cell) => !isPlaceholder(cell) && !isSpecItemId(cell)) ?? "";
          pushItem(items, seen, file, id, textCell, rest.join(" "));
        }
        index++;
      }
      continue;
    }

    const heading = headingBody(line);
    if (heading) {
      const declared = declaredIdAndText(heading);
      if (declared) pushItem(items, seen, file, declared.id, declared.text);
      index++;
      continue;
    }

    const listed = listBody(line);
    if (listed) {
      const declared = declaredIdAndText(stripCheckbox(listed.trim()));
      if (declared) pushItem(items, seen, file, declared.id, declared.text);
      index++;
      continue;
    }

    const bare = declaredIdAndText(line);
    if (bare?.text) {
      pushItem(items, seen, file, bare.id, bare.text);
      index++;
      continue;
    }

    const labeled = labeledId(line);
    if (labeled) {
      let textLine = "";
      for (let look = index + 1; look < lines.length; look++) {
        const next = (lines[look] ?? "").trim();
        if (!next) continue;
        textLine = fieldValue(next) ?? next;
        break;
      }
      pushItem(items, seen, file, labeled, textLine);
      index++;
      continue;
    }

    index++;
  }

  return items;
}
