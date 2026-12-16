/**
 * Inserts meeting entries into the daily note's meetings section:
 *
 *   # 📆 Meetings
 *   ## <recording title>
 *   [[<summary path>|AI Summary]]
 *
 * Entries go after the section's existing content, before the next heading of the
 * same or higher level. Pure string functions so they're easy to reason about.
 */

export interface MeetingEntry {
  title: string;
  linkPath: string;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

function normalizeHeading(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

export interface Section {
  /** Level of the meetings heading (number of #). */
  level: number;
  /** Line index where new entries should be inserted. */
  insertLine: number;
}

export function findSection(lines: string[], heading: string): Section | null {
  const target = normalizeHeading(heading);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = line.match(HEADING);
    if (!m || normalizeHeading(m[2] ?? "") !== target) continue;

    const level = (m[1] ?? "#").length;
    let end = lines.length;
    let fence = false;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? "";
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      if (fence) continue;
      const h = l.match(HEADING);
      if ((h && (h[1] ?? "").length <= level) || /^\s*(---|\*\*\*|___)\s*$/.test(l)) {
        end = j;
        break;
      }
    }
    // Back up over trailing blank lines (and a lone empty bullet) so entries follow the content.
    let insertLine = end;
    while (insertLine > i + 1 && /^\s*(-\s*)?$/.test(lines[insertLine - 1] ?? "")) insertLine--;
    return { level, insertLine };
  }
  return null;
}

/**
 * Section title for a recording inside a daily note. Plaud prefixes names with the
 * recording date ("12-14 Meeting: …", "2026-12-14 …"), which the daily note already
 * conveys, so a leading date is dropped. A name that is only a date/time (a recording
 * Plaud hasn't titled yet) becomes "Recording at <time>".
 */
export function cleanTitle(name: string, startMs: number | null): string {
  const DATE_PREFIX =
    /^\s*(?:(?:19|20)\d{2}[-/.])?(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?![\d])\s*[-–—:|,]?\s*/;
  const TIME_ONLY = /^\s*\d{1,2}:\d{2}(?::\d{2})?\s*([ap]\.?m\.?)?\s*$/i;
  const rest = name.replace(DATE_PREFIX, "").trim();
  if (rest && !TIME_ONLY.test(rest)) return rest;
  if (!rest && name.trim() && !DATE_PREFIX.test(name)) return name.trim();
  if (startMs !== null) {
    const d = new Date(startMs);
    const h = d.getHours();
    return `Recording at ${(h % 12) || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  }
  return name.trim() || "Untitled recording";
}

export function renderEntries(entries: MeetingEntry[], headingLevel: number, label: string): string[] {
  const hashes = "#".repeat(Math.min(headingLevel + 1, 6));
  const out: string[] = [];
  for (const e of entries) {
    const title = e.title.replace(/[\r\n]+/g, " ").trim() || "Untitled recording";
    out.push(`${hashes} ${title}`, `[[${e.linkPath.replace(/\.md$/i, "")}.md|${label}]]`);
  }
  return out;
}

/**
 * Returns the new note text. If the meetings heading isn't found, entries go at
 * `fallbackLine` (the cursor) using level-2 headings.
 */
export function insertEntries(
  content: string,
  heading: string,
  entries: MeetingEntry[],
  label: string,
  fallbackLine: number
): { content: string; usedHeading: boolean } {
  const lines = content.split("\n");
  const section = findSection(lines, heading);
  if (section) {
    lines.splice(section.insertLine, 0, ...renderEntries(entries, section.level, label));
    return { content: lines.join("\n"), usedHeading: true };
  }
  const at = Math.min(Math.max(0, fallbackLine), lines.length);
  lines.splice(at, 0, ...renderEntries(entries, 1, label));
  return { content: lines.join("\n"), usedHeading: false };
}
