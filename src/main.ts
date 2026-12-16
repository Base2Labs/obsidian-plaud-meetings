import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import { DEFAULT_SETTINGS, EMPTY_AUTH, PlaudMeetingsSettings, PlaudMeetingsSettingTab } from "./settings";
import { AuthRequiredError, PlaudAuth, PROTOCOL_ACTION } from "./auth";
import { PlaudClient, Recording } from "./plaud";
import { dailyNoteDate } from "./dailyNote";
import { findExistingCapture, saveCapture } from "./capture";
import { cleanTitle, insertEntries, MeetingEntry } from "./insert";
import { pickRecordings } from "./modal";
import { log } from "./logger";

export default class PlaudMeetingsPlugin extends Plugin {
  settings: PlaudMeetingsSettings = DEFAULT_SETTINGS;
  auth!: PlaudAuth;
  client!: PlaudClient;
  private settingTab!: PlaudMeetingsSettingTab;
  private running = false;

  async onload(): Promise<void> {
    const data = (await this.loadData()) ?? {};
    this.settings = { ...DEFAULT_SETTINGS, ...data, auth: { ...EMPTY_AUTH, ...(data.auth ?? {}) } };
    this.auth = new PlaudAuth(this);
    this.client = new PlaudClient(this.auth);
    log.verbose = this.settings.verboseLogging;
    await log.init(this.app.vault.adapter, `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/debug.log`);
    log.info(`Plugin loaded (v${this.manifest.version})`);

    this.settingTab = new PlaudMeetingsSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => this.auth.handleCallback(params));

    this.addCommand({
      id: "import-meetings-for-daily-note",
      name: "Import meetings into this daily note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.importForFile(file);
        return true;
      },
    });

    this.addCommand({
      id: "connect-account",
      name: "Connect Plaud account",
      callback: () => this.auth.startLogin(),
    });

    this.addCommand({
      id: "disconnect-account",
      name: "Disconnect Plaud account",
      callback: async () => {
        await this.auth.disconnect();
        new Notice("Disconnected from Plaud.");
      },
    });

    this.addRibbonIcon("mic", "Import Plaud meetings into this daily note", () => {
      const file = this.app.workspace.getActiveFile();
      if (file) void this.importForFile(file);
      else new Notice("Open a daily note first.");
    });
  }

  onunload(): void {
    void log.flush();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** Redraw the settings tab if it's on screen, so the Connect/Disconnect state stays current. */
  refreshSettingsTab(): void {
    if (this.settingTab?.containerEl.isConnected) this.settingTab.display();
  }

  /** Cursor line in the open editor for `file`, used when the meetings heading is missing. */
  private cursorLine(file: TFile): number {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file?.path === file.path && view.getMode() === "source") return view.editor.getCursor().line;
    return Number.MAX_SAFE_INTEGER; // end of note
  }

  async importForFile(file: TFile): Promise<void> {
    if (this.running) {
      new Notice("A Plaud import is already running.");
      return;
    }
    const date = dailyNoteDate(this.app, file, this.settings.dailyNoteFormat);
    if (!date) {
      log.warn(`Import skipped: "${file.path}" doesn't match the daily note date format`);
      new Notice("This doesn't look like a daily note: its name doesn't match the daily note date format.");
      return;
    }
    if (!this.auth.isConnected()) {
      log.warn("Import skipped: not connected to Plaud");
      new Notice("Connect your Plaud account first.");
      await this.auth.startLogin();
      return;
    }

    this.running = true;
    const dateLabel = date.format("ddd, MMM D, YYYY");
    log.info(`Import started for ${date.format("YYYY-MM-DD")} (${file.path})`);
    let progress = new Notice(`Fetching Plaud recordings for ${dateLabel}…`, 0);
    try {
      const recordings = await this.client.listRecordings(
        date.clone().startOf("day").valueOf(),
        date.clone().endOf("day").valueOf()
      );
      progress.hide();
      log.info(`Found ${recordings.length} recording(s)`, recordings.map((r) => `${r.fileId} "${r.name}"`));
      if (!recordings.length) {
        new Notice(`No Plaud recordings on ${dateLabel}.`);
        return;
      }

      const noteText = await this.app.vault.read(file);
      const base = this.settings.summariesFolder;
      const existing = new Map<string, TFile>();
      for (const r of recordings) {
        const f = findExistingCapture(this.app, base, r.fileId);
        if (f) existing.set(r.fileId, f);
      }
      const isLinked = (r: Recording) => {
        const f = existing.get(r.fileId);
        return !!f && noteText.includes(f.path.replace(/\.md$/i, ""));
      };

      const chosen = await pickRecordings(
        this.app,
        dateLabel,
        recordings.map((r) => ({ recording: r, alreadyLinked: isLinked(r) }))
      );
      if (!chosen || !chosen.length) {
        log.info("Import cancelled in picker");
        return;
      }
      log.info(`Importing ${chosen.length} selected recording(s)`);

      progress = new Notice("Importing from Plaud…", 0);
      const entries: MeetingEntry[] = [];
      const noSummary: string[] = [];
      const failed: string[] = [];
      for (let i = 0; i < chosen.length; i++) {
        const r = chosen[i]!;
        progress.setMessage(`Saving ${i + 1}/${chosen.length}: ${r.name}`);
        try {
          let capture = existing.get(r.fileId) ?? null;
          if (!capture) {
            const { summary, transcript } = await this.client.getSummaryAndTranscript(
              r.fileId,
              this.settings.includeTranscript
            );
            if (!summary) {
              log.warn(`No summary yet for "${r.name}" (${r.fileId}); skipped`);
              noSummary.push(r.name);
              continue;
            }
            capture = await saveCapture(this.app, base, date, {
              fileId: r.fileId,
              title: r.name,
              startMs: r.startMs,
              summary,
              transcript,
            });
            log.info(`Saved "${r.name}" → ${capture.path}`);
          } else {
            log.info(`Reusing existing summary for "${r.name}" → ${capture.path}`);
          }
          if (!noteText.includes(capture.path.replace(/\.md$/i, ""))) {
            entries.push({ title: cleanTitle(r.name, r.startMs), linkPath: capture.path });
          }
        } catch (e) {
          if (e instanceof AuthRequiredError) throw e;
          log.error(`Failed to import "${r.name}" (${r.fileId})`, e);
          failed.push(r.name);
        }
      }

      if (entries.length) {
        const fallback = this.cursorLine(file);
        let usedHeading = true;
        await this.app.vault.process(file, (content) => {
          const res = insertEntries(content, this.settings.meetingsHeading, entries, this.settings.linkLabel, fallback);
          usedHeading = res.usedHeading;
          return res.content;
        });
        log.info(
          `Inserted ${entries.length} meeting(s) into ${file.path}` +
            (usedHeading ? ` under "${this.settings.meetingsHeading}"` : " at the cursor (heading not found)")
        );
        new Notice(
          `Added ${entries.length} meeting${entries.length === 1 ? "" : "s"}` +
            (usedHeading ? "." : ` (no "${this.settings.meetingsHeading}" heading found, so they went at the cursor).`)
        );
      }
      if (noSummary.length) {
        new Notice(`No Plaud summary yet for: ${noSummary.join(", ")}. Try again after Plaud finishes processing.`, 10000);
      }
      if (failed.length) {
        new Notice(`Couldn't import: ${failed.join(", ")}. See the log in Plaud Meetings settings.`, 10000);
      }
      if (!entries.length && !noSummary.length && !failed.length) {
        new Notice("Those meetings are already in this note.");
      }
    } catch (e) {
      log.error("Import failed", e);
      if (e instanceof AuthRequiredError) {
        new Notice("Your Plaud session expired. Reconnect from the plugin settings.", 8000);
      } else {
        new Notice(`Plaud import failed: ${e instanceof Error ? e.message : String(e)}`, 8000);
      }
    } finally {
      progress.hide();
      this.running = false;
      log.info("Import finished");
    }
  }
}
