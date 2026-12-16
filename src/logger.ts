import type { DataAdapter } from "obsidian";

/**
 * Small persistent log, viewable in the plugin settings.
 *
 * - Kept in memory (last MAX_LINES) and mirrored to `<plugin dir>/debug.log` so it
 *   survives a restart: transient errors can be read after the fact, on mobile too.
 * - error/warn/info are always recorded; debug only when verbose logging is on.
 * - Anything that looks like a token or OAuth code is masked before it is stored.
 */

export type Level = "debug" | "info" | "warn" | "error";

const MAX_LINES = 500;
const FLUSH_DELAY_MS = 1000;

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

function timestamp(d = new Date()): string {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

/** Mask JWTs, bearer tokens and token/code/verifier parameters. */
export function redact(text: string): string {
  return text
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}(\.[\w-]+)?/g, "[redacted]")
    .replace(/(Bearer\s+)[\w.~+/=-]+/gi, "$1[redacted]")
    .replace(
      /((?:access_token|refresh_token|code|code_verifier|token)["']?\s*[=:]\s*["']?)[^\s&"',}]+/gi,
      "$1[redacted]"
    );
}

/** One-line description of an error, including Plaud error fields when present. */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const extra: string[] = [];
  const x = e as Error & { code?: unknown; status?: unknown; requestId?: unknown };
  if (x.status !== undefined) extra.push(`status=${String(x.status)}`);
  if (x.requestId) extra.push(`request_id=${String(x.requestId)}`);
  return `${e.name}: ${e.message}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

class Logger {
  private lines: string[] = [];
  private adapter: DataAdapter | null = null;
  private path = "";
  private flushTimer: number | null = null;
  private listeners = new Set<() => void>();
  verbose = false;

  /** Attach persistence and load the previous log. */
  async init(adapter: DataAdapter, path: string): Promise<void> {
    this.adapter = adapter;
    this.path = path;
    try {
      if (await adapter.exists(path)) {
        const previous = (await adapter.read(path)).split("\n").filter(Boolean);
        this.lines = [...previous, ...this.lines].slice(-MAX_LINES);
      }
    } catch (e) {
      console.error("[plaud-meetings] could not read log", e);
    }
  }

  private write(level: Level, msg: string, detail?: unknown): void {
    if (level === "debug" && !this.verbose) return;
    let text = msg;
    if (detail !== undefined) text += ` — ${detail instanceof Error ? describeError(detail) : safeJson(detail)}`;
    const line = `${timestamp()} ${level.toUpperCase().padEnd(5)} ${redact(text).replace(/\s*\n\s*/g, " ⏎ ")}`;
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);

    const consoleFn = level === "error" ? console.error : level === "warn" ? console.warn : console.debug;
    consoleFn("[plaud-meetings]", line);

    this.scheduleFlush();
    for (const l of this.listeners) l();
  }

  debug(msg: string, detail?: unknown): void {
    this.write("debug", msg, detail);
  }
  info(msg: string, detail?: unknown): void {
    this.write("info", msg, detail);
  }
  warn(msg: string, detail?: unknown): void {
    this.write("warn", msg, detail);
  }
  error(msg: string, detail?: unknown): void {
    this.write("error", msg, detail);
  }

  text(): string {
    return this.lines.join("\n");
  }

  get size(): number {
    return this.lines.length;
  }

  async clear(): Promise<void> {
    this.lines = [];
    await this.flush();
    for (const l of this.listeners) l();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private scheduleFlush(): void {
    if (!this.adapter || this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.adapter) return;
    try {
      await this.adapter.write(this.path, this.lines.length ? this.text() + "\n" : "");
    } catch (e) {
      console.error("[plaud-meetings] could not write log", e);
    }
  }
}

function safeJson(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = new Logger();

/** Kept for existing call sites. */
export function error(msg: string, detail?: unknown): void {
  log.error(msg, detail);
}
export function debug(msg: string, detail?: unknown): void {
  log.debug(msg, detail);
}
