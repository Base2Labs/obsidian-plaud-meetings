import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type PlaudMeetingsPlugin from "./main";
import { log } from "./logger";

export interface PlaudAuthState {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms; 0 when unknown. */
  expiresAt: number;
  /** PKCE state for a login that is in flight (persisted: mobile may reload the app mid-login). */
  pendingVerifier: string;
  pendingState: string;
}

export interface PlaudMeetingsSettings {
  /** Root folder for saved summaries; date subfolders YYYY/MM-MMMM/DD are added below it. */
  summariesFolder: string;
  /** Heading in the daily note under which meeting sections are inserted. */
  meetingsHeading: string;
  /** Text of the wikilink that points at the saved summary note. */
  linkLabel: string;
  /** Moment format of the daily note's file name; blank = read from the Daily Notes core plugin. */
  dailyNoteFormat: string;
  /** Append the full transcript below the summary in the saved note. */
  includeTranscript: boolean;
  /** Also log every API call (operation, status, timing). Errors are always logged. */
  verboseLogging: boolean;
  auth: PlaudAuthState;
}

export const EMPTY_AUTH: PlaudAuthState = {
  clientId: "",
  accessToken: "",
  refreshToken: "",
  expiresAt: 0,
  pendingVerifier: "",
  pendingState: "",
};

export const DEFAULT_SETTINGS: PlaudMeetingsSettings = {
  summariesFolder: "3 Resources/AI Summaries",
  meetingsHeading: "📆 Meetings",
  linkLabel: "AI Summary",
  dailyNoteFormat: "",
  includeTranscript: false,
  verboseLogging: false,
  auth: { ...EMPTY_AUTH },
};

export class PlaudMeetingsSettingTab extends PluginSettingTab {
  private unsubscribeLog: (() => void) | null = null;

  constructor(app: App, private plugin: PlaudMeetingsPlugin) {
    super(app, plugin);
  }

  hide(): void {
    this.unsubscribeLog?.();
    this.unsubscribeLog = null;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.unsubscribeLog?.();
    const s = this.plugin.settings;

    const connected = this.plugin.auth.isConnected();
    new Setting(containerEl)
      .setName("Plaud account")
      .setDesc(
        connected
          ? "Connected. Recordings are read from mcp.plaud.ai with your Plaud authorization."
          : "Not connected. Sign in to Plaud in your browser; it returns you to Obsidian when done."
      )
      .addButton((b) =>
        connected
          ? b.setButtonText("Disconnect").onClick(async () => {
              await this.plugin.auth.disconnect();
              new Notice("Disconnected from Plaud.");
              this.display();
            })
          : b
              .setCta()
              .setButtonText("Connect")
              .onClick(() => this.plugin.auth.startLogin())
      );

    new Setting(containerEl)
      .setName("Summaries folder")
      .setDesc(
        "Where summary notes are saved. Each one goes in a YYYY/MM-MMMM/DD subfolder for the daily note's date, named 'AI Summary YYYYMMDD - N'."
      )
      .addText((t) =>
        t
          .setPlaceholder(DEFAULT_SETTINGS.summariesFolder)
          .setValue(s.summariesFolder)
          .onChange(async (v) => {
            s.summariesFolder = v.trim().replace(/^\/+|\/+$/g, "") || DEFAULT_SETTINGS.summariesFolder;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Meetings heading")
      .setDesc("Heading in the daily note to add meetings under. If it's missing, meetings are inserted at the cursor.")
      .addText((t) =>
        t
          .setPlaceholder(DEFAULT_SETTINGS.meetingsHeading)
          .setValue(s.meetingsHeading)
          .onChange(async (v) => {
            s.meetingsHeading = v.trim() || DEFAULT_SETTINGS.meetingsHeading;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Link label")
      .setDesc("Text shown for the link to each saved summary.")
      .addText((t) =>
        t
          .setPlaceholder(DEFAULT_SETTINGS.linkLabel)
          .setValue(s.linkLabel)
          .onChange(async (v) => {
            s.linkLabel = v.trim() || DEFAULT_SETTINGS.linkLabel;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Daily note date format")
      .setDesc(
        "Moment.js format of the daily note's file name, e.g. YYYY-MMM-DD. Leave blank to use the Daily Notes plugin's format."
      )
      .addText((t) =>
        t
          .setPlaceholder("(from Daily Notes)")
          .setValue(s.dailyNoteFormat)
          .onChange(async (v) => {
            s.dailyNoteFormat = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Include transcript")
      .setDesc("Also save the full transcript below the summary in each summary note.")
      .addToggle((tg) =>
        tg.setValue(s.includeTranscript).onChange(async (v) => {
          s.includeTranscript = v;
          await this.plugin.saveSettings();
        })
      );

    this.displayLog(containerEl);
  }

  private displayLog(containerEl: HTMLElement): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName("Logging").setHeading();

    new Setting(containerEl)
      .setName("Verbose logging")
      .setDesc("Also record every Plaud API call with its status and timing. Errors and import steps are always recorded.")
      .addToggle((tg) =>
        tg.setValue(s.verboseLogging).onChange(async (v) => {
          s.verboseLogging = v;
          log.verbose = v;
          await this.plugin.saveSettings();
        })
      );

    let textarea: HTMLTextAreaElement | null = null;
    const render = () => {
      if (!textarea) return;
      textarea.value = log.size ? log.text() : "(log is empty)";
      textarea.scrollTop = textarea.scrollHeight;
    };

    new Setting(containerEl)
      .setName("Recent log")
      .setDesc("Newest entries at the bottom; the last 500 lines are kept in debug.log in the plugin folder. Tokens are masked.")
      .addButton((b) =>
        b.setButtonText("Copy").onClick(async () => {
          try {
            await navigator.clipboard.writeText(log.text());
            new Notice("Plaud log copied.");
          } catch {
            textarea?.select();
            new Notice("Couldn't copy automatically; the log is selected so you can copy it.");
          }
        })
      )
      .addButton((b) =>
        b.setButtonText("Clear").onClick(async () => {
          await log.clear();
          new Notice("Plaud log cleared.");
        })
      );

    textarea = containerEl.createEl("textarea", { cls: "plaud-meetings-log" });
    textarea.readOnly = true;
    textarea.rows = 14;
    textarea.spellcheck = false;
    render();
    this.unsubscribeLog = log.onChange(render);
  }
}
