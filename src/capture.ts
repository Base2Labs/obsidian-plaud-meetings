import { App, TFile, normalizePath, moment } from "obsidian";

type Moment = ReturnType<typeof moment>;

/**
 * Saves summaries exactly where the "AI Summary Capture" Templater script did:
 *   {base}/YYYY/MM-MMMM/DD/AI Summary YYYYMMDD - {seq}.md
 * with {seq} = highest sequence already in that folder + 1. The one change is the
 * date: it comes from the daily note, not from today.
 *
 * Each note carries `plaud_file_id` in its front matter so re-running the import
 * reuses the existing note instead of creating a duplicate.
 */

export function captureFolder(base: string, date: Moment): string {
  return normalizePath(`${base}/${date.format("YYYY")}/${date.format("MM-MMMM")}/${date.format("DD")}`);
}

async function ensureFolder(app: App, path: string): Promise<void> {
  let current = "";
  for (const part of path.split("/")) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      try {
        await app.vault.createFolder(current);
      } catch {
        /* created concurrently / already exists */
      }
    }
  }
}

/** Existing capture for a Plaud recording anywhere under the base folder. */
export function findExistingCapture(app: App, base: string, fileId: string): TFile | null {
  const prefix = normalizePath(base) + "/";
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.startsWith(prefix)) continue;
    const fm = app.metadataCache.getFileCache(f)?.frontmatter;
    if (fm && String(fm.plaud_file_id ?? "") === fileId) return f;
  }
  return null;
}

function nextSequence(app: App, folder: string, filePrefix: string): number {
  let max = 0;
  for (const f of app.vault.getFiles()) {
    if (!f.path.startsWith(folder + "/") || !f.name.startsWith(filePrefix)) continue;
    const m = f.name.match(/ - (\d+)(?:\.[^.]*)?$/);
    const n = m?.[1] ? parseInt(m[1], 10) : NaN;
    if (!Number.isNaN(n) && n > max) max = n;
  }
  return max + 1;
}

function yamlString(s: string): string {
  return JSON.stringify(s); // JSON strings are valid YAML scalars
}

export interface CaptureInput {
  fileId: string;
  title: string;
  startMs: number | null;
  summary: string;
  transcript: string | null;
}

export async function saveCapture(app: App, base: string, date: Moment, input: CaptureInput): Promise<TFile> {
  const folder = captureFolder(base, date);
  await ensureFolder(app, folder);

  const filePrefix = `AI Summary ${date.format("YYYYMMDD")} - `;
  const fm = [
    "---",
    `plaud_file_id: ${yamlString(input.fileId)}`,
    `plaud_title: ${yamlString(input.title)}`,
    ...(input.startMs ? [`recorded: ${moment(input.startMs).format("YYYY-MM-DDTHH:mm")}`] : []),
    "---",
    "",
  ].join("\n");
  let body = fm + input.summary.trim() + "\n";
  if (input.transcript) body += `\n---\n\n## Transcript\n\n${input.transcript.trim()}\n`;

  // Retry on a name collision (e.g. a sync landing a file between scan and create).
  for (let attempt = 0; attempt < 5; attempt++) {
    const path = normalizePath(`${folder}/${filePrefix}${nextSequence(app, folder, filePrefix) + attempt}.md`);
    if (app.vault.getAbstractFileByPath(path)) continue;
    try {
      return await app.vault.create(path, body);
    } catch (e) {
      if (attempt === 4) throw e;
    }
  }
  throw new Error("Could not create summary note.");
}
