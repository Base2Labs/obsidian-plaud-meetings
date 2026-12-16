import { App, Modal, Setting, moment } from "obsidian";
import type { Recording } from "./plaud";
import { cleanTitle } from "./insert";

export interface PickItem {
  recording: Recording;
  /** Already linked in this daily note. */
  alreadyLinked: boolean;
}

/** Lets the user choose which of the day's recordings to import. New ones are pre-selected. */
class PickRecordingsModal extends Modal {
  private resolve!: (value: Recording[] | null) => void;
  private selected = new Set<string>();
  private done = false;

  constructor(app: App, private dateLabel: string, private items: PickItem[]) {
    super(app);
    for (const i of items) if (!i.alreadyLinked) this.selected.add(i.recording.fileId);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("plaud-meetings-modal");
    contentEl.createEl("h3", { text: `Plaud recordings · ${this.dateLabel}` });

    for (const { recording: r, alreadyLinked } of this.items) {
      const time = r.startMs ? moment(r.startMs).format("h:mm A") : "";
      const mins = r.durationMs ? `${Math.max(1, Math.round(r.durationMs / 60000))} min` : "";
      const desc = [time, mins, alreadyLinked ? "already in this note" : ""].filter(Boolean).join(" · ");
      new Setting(contentEl)
        .setName(cleanTitle(r.name, r.startMs))
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(this.selected.has(r.fileId)).onChange((v) => {
            if (v) this.selected.add(r.fileId);
            else this.selected.delete(r.fileId);
          })
        );
    }

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText("Import")
          .onClick(() =>
            this.finish(this.items.map((i) => i.recording).filter((r) => this.selected.has(r.fileId)))
          )
      );
  }

  private finish(value: Recording[] | null): void {
    this.done = true;
    this.resolve(value);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.done) this.resolve(null);
  }

  pick(): Promise<Recording[] | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }
}

export function pickRecordings(app: App, dateLabel: string, items: PickItem[]): Promise<Recording[] | null> {
  return new PickRecordingsModal(app, dateLabel, items).pick();
}
