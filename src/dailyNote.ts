import { App, TFile, moment } from "obsidian";

type Moment = ReturnType<typeof moment>;

/** The Daily Notes core plugin's file-name format, e.g. "YYYY/MM-MMMM/YYYY-MMM-DD". */
function dailyNotesFormat(app: App): { format: string; folder: string } | null {
  const internal = (app as any).internalPlugins?.getPluginById?.("daily-notes");
  const opts = internal?.instance?.options;
  if (opts && typeof opts.format === "string" && opts.format) {
    return { format: opts.format, folder: String(opts.folder ?? "").replace(/^\/+|\/+$/g, "") };
  }
  return null;
}

/**
 * The date a daily note is for, from its file name (not its creation time: a note
 * for Dec 10 may well be written on Dec 11). Returns null if the file isn't a daily note.
 */
export function dailyNoteDate(app: App, file: TFile, overrideFormat: string): Moment | null {
  const candidates: Array<{ value: string; format: string }> = [];
  if (overrideFormat) {
    candidates.push({ value: file.basename, format: overrideFormat });
  }
  const dn = dailyNotesFormat(app);
  if (dn) {
    // Formats can contain folders ("YYYY/MM-MMMM/YYYY-MMM-DD"): try the full relative path,
    // then the last path segment against the basename.
    const pathNoExt = file.path.replace(/\.md$/i, "");
    const rel = dn.folder && pathNoExt.startsWith(`${dn.folder}/`) ? pathNoExt.slice(dn.folder.length + 1) : pathNoExt;
    candidates.push({ value: rel, format: dn.format });
    const lastSegment = dn.format.split("/").pop() ?? dn.format;
    candidates.push({ value: file.basename, format: lastSegment });
  }
  candidates.push({ value: file.basename, format: "YYYY-MM-DD" });

  for (const c of candidates) {
    const m = moment(c.value, c.format, true);
    if (m.isValid()) return m;
  }
  return null;
}
