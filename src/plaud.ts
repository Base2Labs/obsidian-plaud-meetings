import { requestUrl } from "obsidian";
import { AuthRequiredError, PLAUD_BASE, PlaudAuth } from "./auth";
import { describeError, log } from "./logger";

/**
 * Plaud has two backends, chosen per account by the hosted server (mcp.plaud.ai):
 *
 * - Upgraded ("identity") accounts: the V2 read API, POST /api/v2/read/{operation}.
 * - Classic ("portal") accounts: V2 answers 501 UNSUPPORTED, and only the legacy MCP
 *   tools work (list_files, get_file, get_note, get_transcript). Those are called over
 *   the hosted MCP endpoint itself (POST /mcp, stateless Streamable HTTP, JSON-RPC).
 *
 * The client tries V2 first and switches to the MCP tools for the rest of the session
 * once the server reports a classic account (V2 operations used: list_recordings,
 * get_recording, read_content; each a POST with a JSON body).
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
  if (typeof v === "string" && v.trim()) {
    let t = v.trim();
    // Plaud returns zone-less ISO timestamps in UTC; Date.parse would read them as local time.
    if (/\d{2}:\d{2}/.test(t) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) t = `${t.replace(" ", "T")}Z`;
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/** Legacy durations are not documented as ms or s: treat small values as seconds. */
function durationToMs(v: unknown): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n < 36_000 ? n * 1000 : n;
}

function ymd(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function isClassicChainRefusal(e: unknown): boolean {
  return e instanceof PlaudApiError && e.status === 501 && e.code === "UNSUPPORTED";
}

export class PlaudClient {
  /** Which backend this account uses; learned from the first V2 call each session. */
  private mode: "unknown" | "v2" | "legacy" = "unknown";
  private rpcId = 0;

  constructor(private auth: PlaudAuth) {}

  /** Forget the detected backend (e.g. after reconnecting, when the account may have been upgraded). */
  resetMode(): void {
    this.mode = "unknown";
  }

  /**
   * Call one tool on Plaud's hosted MCP server. The server is stateless (no session),
   * so a single tools/call request is self-contained. Responses may be SSE-framed.
   */
  private async callTool<T = any>(name: string, args: Record<string, unknown>, retried = false): Promise<T> {
    const token = await this.auth.getAccessToken(retried);
    const id = ++this.rpcId;
    const started = Date.now();
    let res;
    try {
      res = await requestUrl({
        url: `${PLAUD_BASE}/mcp`,
        method: "POST",
        contentType: "application/json",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
        throw: false,
      });
    } catch (e) {
      log.error(`MCP ${name} network error after ${Date.now() - started} ms`, { args, error: describeError(e) });
      throw new PlaudApiError("NETWORK_ERROR", 0, e instanceof Error ? e.message : String(e));
    }
    const ms = Date.now() - started;
    const requestId = res.headers?.["x-request-id"];

    if (res.status === 401 && !retried) {
      log.warn(`MCP ${name} → 401, refreshing token and retrying once`);
      return this.callTool<T>(name, args, true);
    }
    if (res.status === 401) {
      log.error(`MCP ${name} → 401 after token refresh; reconnect required`);
      throw new AuthRequiredError();
    }
    if (res.status >= 300) {
      const code = res.status === 429 ? "RATE_LIMITED" : STATUS_CODES[res.status] ?? "UPSTREAM_ERROR";
      log.error(`MCP ${name} → ${res.status} ${code} in ${ms} ms`, {
        args,
        body: res.text.slice(0, 300),
        request_id: requestId,
        retry_after: res.headers?.["retry-after"],
      });
      throw new PlaudApiError(code, res.status, res.text.slice(0, 200), requestId);
    }

    const message = parseRpcResponse(res.text, id);
    if (!message) {
      log.error(`MCP ${name} → unreadable response in ${ms} ms`, { body: res.text.slice(0, 300), request_id: requestId });
      throw new PlaudApiError("BAD_RESPONSE", res.status, "Unreadable response from the Plaud MCP server.", requestId);
    }
    if (message.error) {
      log.error(`MCP ${name} → JSON-RPC error ${message.error.code} in ${ms} ms`, { args, error: message.error });
      throw new PlaudApiError("MCP_ERROR", res.status, String(message.error.message ?? "MCP error"), requestId);
    }
    const result = message.result ?? {};
    const text = Array.isArray(result.content)
      ? result.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("\n")
      : "";
    if (result.isError) {
      const code = result.structuredContent?.error?.code ?? "TOOL_ERROR";
      log.error(`MCP ${name} → tool error ${code} in ${ms} ms`, { args, detail: text.slice(0, 300), request_id: requestId });
      throw new PlaudApiError(String(code), res.status, text.slice(0, 300), requestId);
    }
    log.debug(`MCP ${name} → ok in ${ms} ms`, args);
    return (result.structuredContent ?? { text }) as T;
  }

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

  /** All recordings whose start time falls in [startMs, endMs] (inclusive), oldest first. */
  async listRecordings(startMs: number, endMs: number): Promise<Recording[]> {
    if (this.mode !== "legacy") {
      try {
        const out = await this.listRecordingsV2(startMs, endMs);
        this.mode = "v2";
        return out;
      } catch (e) {
        if (!isClassicChainRefusal(e)) throw e;
        this.mode = "legacy";
        log.info("This Plaud account uses the classic backend; switching to the legacy MCP tools");
      }
    }
    return this.listRecordingsLegacy(startMs, endMs);
  }

  private async listRecordingsV2(startMs: number, endMs: number): Promise<Recording[]> {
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

  /**
   * Legacy list_files. Its date filter takes whole days in the server's timezone, so ask
   * for the neighbouring days too and filter to the local day here. Rows come newest first.
   */
  private async listRecordingsLegacy(startMs: number, endMs: number): Promise<Recording[]> {
    const DAY = 86_400_000;
    const out: Recording[] = [];
    const seen = new Set<string>();
    const pageSize = 100;
    for (let page = 1; page <= 20; page++) {
      const result = await this.callTool("list_files", {
        page,
        page_size: pageSize,
        date_from: ymd(startMs - DAY),
        date_to: ymd(endMs + DAY),
      });
      const rows: any[] = Array.isArray(result?.data) ? result.data : Array.isArray(result?.files) ? result.files : [];
      let olderThanWindow = rows.length > 0;
      for (const r of rows) {
        const fileId = String(r.id ?? r.file_id ?? "");
        const start = parseMs(r.start_at) ?? parseMs(r.created_at);
        if (start === null || start >= startMs) olderThanWindow = false;
        if (!fileId || seen.has(fileId) || start === null || start < startMs || start > endMs) continue;
        seen.add(fileId);
        out.push({
          fileId,
          name: String(r.name ?? r.title ?? r.filename ?? "Untitled recording").trim(),
          startMs: start,
          durationMs: durationToMs(r.duration),
        });
      }
      log.debug(`list_files page ${page}: ${rows.length} row(s), ${out.length} on this day so far`);
      // Stop at a short page, or once a whole page predates the day (in case the date filter was ignored).
      if (rows.length < pageSize || olderThanWindow) break;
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
    if (this.mode === "legacy") return this.getSummaryAndTranscriptLegacy(fileId, withTranscript);
    return this.getSummaryAndTranscriptV2(fileId, withTranscript);
  }

  private async getSummaryAndTranscriptLegacy(
    fileId: string,
    withTranscript: boolean
  ): Promise<{ summary: string | null; transcript: string | null }> {
    const result = await this.callTool("get_note", { file_id: fileId });
    const notes: any[] = Array.isArray(result?.notes) ? result.notes : [];
    const body = (n: any): string =>
      typeof n?.data_content === "string" ? n.data_content : n?.data_content ? JSON.stringify(n.data_content, null, 2) : "";
    const withText = notes.filter((n) => body(n).trim());
    // Prefer a summary-type note; otherwise the first note that has content.
    const summaryNote =
      withText.find((n) => /sum/i.test(String(n?.data_type ?? "")) || /summary/i.test(String(n?.data_title ?? ""))) ??
      withText[0];
    if (!summaryNote) {
      log.info(`No readable note for ${fileId}`, {
        notes: notes.map((n) => `${n?.data_type ?? "?"}${n?.data_content_error ? " (error)" : body(n) ? "" : " (empty)"}`),
      });
    } else {
      log.debug(`Using note type ${String(summaryNote.data_type ?? "?")} for ${fileId}`, {
        available: notes.map((n) => String(n?.data_type ?? "?")),
      });
    }
    const summary = summaryNote ? body(summaryNote).trim() || null : null;
    const transcript = withTranscript ? await this.legacyTranscript(fileId) : null;
    return { summary, transcript };
  }

  /** Legacy get_transcript: polished transcript when available, else the raw one; all pages. */
  private async legacyTranscript(fileId: string): Promise<string | null> {
    for (const block of ["transaction_polish", "transaction"]) {
      const parts: string[] = [];
      let cursor: string | undefined;
      let found = true;
      for (let page = 0; page < 200; page++) {
        const r = await this.callTool("get_transcript", {
          file_id: fileId,
          block,
          limit: 500,
          ...(cursor ? { cursor } : {}),
        });
        const items = [r?.items, r?.segments, r?.data].find(Array.isArray) as any[] | undefined;
        if (items) parts.push(...items.map(formatItem));
        else if (typeof r?.text === "string") {
          if (/^Block ".*" not available/.test(r.text)) {
            found = false;
            break;
          }
          parts.push(r.text);
        }
        const next = typeof r?.next_cursor === "string" ? r.next_cursor : undefined;
        if (!next || r?.complete === true) break;
        cursor = next;
      }
      if (found && parts.join("").trim()) return parts.join("").trim();
    }
    log.info(`No transcript available for ${fileId}`);
    return null;
  }

  private async getSummaryAndTranscriptV2(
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

/** The JSON-RPC response with `id` from a JSON body or an SSE stream of `data:` lines. */
function parseRpcResponse(body: string, id: number): any | null {
  const candidates: string[] = [];
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) candidates.push(trimmed);
  else {
    // SSE: events separated by blank lines; an event's data may span several `data:` lines.
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) candidates.push(data);
    }
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const hit = messages.find((m) => m && m.id === id && ("result" in m || "error" in m));
      if (hit) return hit;
    } catch {
      /* skip non-JSON events */
    }
  }
  return null;
}
