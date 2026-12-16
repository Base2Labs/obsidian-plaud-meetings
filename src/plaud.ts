import { requestUrl } from "obsidian";
import { AuthRequiredError, PLAUD_BASE, PlaudAuth } from "./auth";
import { describeError, log } from "./logger";

/**
 * Thin client for Plaud's public V2 read API — the HTTP surface behind the hosted
 * Plaud MCP tools (list_recordings, get_recording, read_content).
 * Each operation is POST {base}/api/v2/read/{operation} with a JSON body.
 */

export interface Recording {
  fileId: string;
  name: string;
  /** Recording start (epoch ms) when known, else creation time. */
  startMs: number | null;
  durationMs: number | null;
}

interface ContentEntry {
  content_type?: string;
  content_id?: string | null;
  object_id?: string | null;
  availability?: string;
}

export class PlaudApiError extends Error {
  constructor(public code: string, public status: number, detail?: string, public requestId?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PlaudApiError";
  }
}

const STATUS_CODES: Record<number, string> = {
  400: "INVALID_ARGUMENT",
  401: "AUTH_REQUIRED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  429: "RATE_LIMITED",
  504: "TIMEOUT",
};

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function parseMs(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return n < 1e12 ? n * 1000 : n; // tolerate epoch seconds
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export class PlaudClient {
  constructor(private auth: PlaudAuth) {}

  private async read<T = any>(operation: string, args: Record<string, unknown>, retried = false): Promise<T> {
    const token = await this.auth.getAccessToken(retried);
    const started = Date.now();
    let res;
    try {
      res = await requestUrl({
        url: `${PLAUD_BASE}/api/v2/read/${operation}`,
        method: "POST",
        contentType: "application/json",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        body: JSON.stringify(args),
        throw: false,
      });
    } catch (e) {
      // requestUrl throws (rather than returning a status) on network failures: offline, DNS, TLS, timeouts.
      log.error(`${operation} network error after ${Date.now() - started} ms`, { args, error: describeError(e) });
      throw new PlaudApiError("NETWORK_ERROR", 0, e instanceof Error ? e.message : String(e));
    }
    const ms = Date.now() - started;

    if (res.status === 401 && !retried) {
      log.warn(`${operation} → 401, refreshing token and retrying once`);
      return this.read<T>(operation, args, true);
    }
    if (res.status >= 300) {
      if (res.status === 401) {
        log.error(`${operation} → 401 after token refresh; reconnect required`);
        throw new AuthRequiredError();
      }
      let code = STATUS_CODES[res.status] ?? "UPSTREAM_ERROR";
      let detail: string | undefined;
      let body: any;
      try {
        body = JSON.parse(res.text);
      } catch {
        /* non-JSON error body */
      }
      const err = body?.error;
      if (typeof err?.code === "string") code = err.code;
      if (typeof err?.message === "string") detail = err.message.slice(0, 300);
      const requestId =
        [err?.request_id, body?.req_id, res.headers?.["x-request-id"]].find(
          (v): v is string => typeof v === "string" && v.length > 0
        ) ?? undefined;
      log.error(`${operation} → ${res.status} ${code} in ${ms} ms`, {
        args,
        detail: detail ?? (body ? undefined : res.text.slice(0, 300)),
        request_id: requestId,
        retry_after: res.headers?.["retry-after"],
      });
      throw new PlaudApiError(code, res.status, detail, requestId);
    }
    log.debug(`${operation} → ${res.status} in ${ms} ms`, args);
    return res.json as T;
  }

  /** All recordings whose start time falls in [startMs, endMs] (inclusive). */
  async listRecordings(startMs: number, endMs: number): Promise<Recording[]> {
    const out: Recording[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.read("list_recordings", {
        start_date: startMs,
        end_date: endMs,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const rows: any[] = Array.isArray(result?.recordings) ? result.recordings : [];
      for (const r of rows) {
        const fileId = String(r.file_id ?? r.id ?? "");
        if (!fileId || seen.has(fileId)) continue;
        seen.add(fileId);
        out.push({
          fileId,
          name: String(r.name ?? r.title ?? r.file_name ?? "Untitled recording").trim(),
          startMs: parseMs(r.start_at_ms ?? r.start_at ?? r.created_at_ms ?? r.created_at),
          durationMs: num(r.duration_ms),
        });
      }
      const next = typeof result?.next_cursor === "string" ? result.next_cursor : undefined;
      if (!next || rows.length === 0) break;
      cursor = next;
    }
    return out.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  }

  private async contents(fileId: string): Promise<ContentEntry[]> {
    const result = await this.read("get_recording", { file_id: fileId });
    return Array.isArray(result?.contents) ? result.contents : [];
  }

  /** Read every page of one content object and return it as Markdown text. */
  private async readAll(fileId: string, entry: ContentEntry): Promise<string> {
    const idArgs = entry.content_id ? { content_id: entry.content_id } : { object_id: entry.object_id };
    const parts: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const r = await this.read("read_content", {
        file_id: fileId,
        ...idArgs,
        ...(cursor ? { cursor } : {}),
      });
      if (typeof r?.text === "string") parts.push(r.text);
      else if (Array.isArray(r?.items)) parts.push(...r.items.map(formatItem));
      const next = typeof r?.next_cursor === "string" ? r.next_cursor : undefined;
      if (!next || r?.complete === true) break;
      cursor = next;
    }
    // Text pages are character slices of one body; formatted items already end in newlines.
    return parts.join("");
  }

  private pick(entries: ContentEntry[], types: string[]): ContentEntry | undefined {
    for (const t of types) {
      const hit = entries.find(
        (e) =>
          String(e.content_type ?? "").toUpperCase() === t &&
          (e.content_id || e.object_id) &&
          e.availability !== "unsupported"
      );
      if (hit) return hit;
    }
    return undefined;
  }

  /** The AI summary (Markdown) and, if asked, the transcript. Missing parts come back null. */
  async getSummaryAndTranscript(
    fileId: string,
    withTranscript: boolean
  ): Promise<{ summary: string | null; transcript: string | null }> {
    const entries = await this.contents(fileId);
    const summaryEntry = this.pick(entries, ["SUMMARY"]);
    const transcriptEntry = withTranscript
      ? this.pick(entries, ["POLISHED_TRANSCRIPT", "TRANSCRIPT"])
      : undefined;
    if (!summaryEntry) {
      log.info(`No readable SUMMARY for ${fileId}`, {
        contents: entries.map((e) => `${e.content_type ?? "?"}:${e.availability ?? "?"}`),
      });
    }
    const summary = summaryEntry ? (await this.readAll(fileId, summaryEntry)).trim() || null : null;
    const transcript = transcriptEntry ? (await this.readAll(fileId, transcriptEntry)).trim() || null : null;
    return { summary, transcript };
  }
}

function formatTimestamp(v: unknown): string {
  const ms = num(v);
  if (ms === null) return "";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** One transcript segment (or other list item) as a Markdown line. */
function formatItem(item: any): string {
  if (typeof item === "string") return `${item}\n`;
  const text = String(item?.content ?? item?.text ?? "").trim();
  const speaker = String(item?.speaker ?? item?.speaker_name ?? "").trim();
  const ts = formatTimestamp(item?.start_time ?? item?.start_ms ?? item?.start);
  const prefix = [ts && `\`${ts}\``, speaker && `**${speaker}**`].filter(Boolean).join(" ");
  return `${prefix ? `${prefix}: ` : ""}${text}\n\n`;
}
