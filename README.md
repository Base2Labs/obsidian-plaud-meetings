# Plaud Meetings

An Obsidian plugin that pulls your [Plaud](https://www.plaud.ai) recording summaries into the daily note you have open. Each recording gets its own section, titled with the recording's name, and a link to a saved note that holds the AI summary.

It replaces the old "copy the summary, then run the *AI Summary Capture* Templater script" routine. Summaries are saved in the same place, with the same names:

```
3 Resources/AI Summaries/YYYY/MM-MMMM/DD/AI Summary YYYYMMDD - N.md
```

The result in the daily note:

```markdown
# 📆 Meetings
## AI Gateway Standup
[[3 Resources/AI Summaries/2026/12-December/10/AI Summary 20261210 - 1.md|AI Summary]]
## LLM Latency
[[3 Resources/AI Summaries/2026/12-December/10/AI Summary 20261210 - 2.md|AI Summary]]
```

Works on desktop, iPhone/iPad, and Android.

## How it works

1. Reads the date from the daily note's **file name** (using the Daily Notes plugin's format), not from today's date. A note for Dec 10 gets Dec 10's recordings even if you run the import on Dec 11.
2. Lists that day's recordings from Plaud and shows them in a picker. Recordings already linked in the note start unchecked.
3. For each recording you pick, it fetches the AI summary and saves it as a new summary note. Front matter: `plaud_file_id`, `plaud_title`, `recorded`.
4. Adds a `## <title>` heading plus a link under the **📆 Meetings** heading. If that heading is missing, the entries go at the cursor.

Re-running the import is safe. Recordings that already have a summary note reuse it rather than creating a copy, and recordings already linked in the note are not added twice. If Plaud hasn't finished a summary yet, that recording is skipped and named in a notice, so you can run the import again later.

## Plaud connection

The documented Plaud MCP server runs as a local `npx` process. Obsidian mobile can't run that. Instead, this plugin talks directly to the hosted service the official `@plaud-ai/cli` and `@plaud-ai/mcp` packages use (`https://mcp.plaud.ai`):

- **Sign-in:** OAuth 2.1 with PKCE and dynamic client registration. The redirect URI is `obsidian://plaud-auth`, so sign-in returns straight to Obsidian. No local callback server is needed.
- **Data:** Plaud serves accounts on one of two backends, and the plugin detects which one yours uses:
  - **Upgraded accounts:** the V2 read API (`POST /api/v2/read/{list_recordings,get_recording,read_content}`).
  - **Classic accounts:** V2 refuses these with `501 UNSUPPORTED` ("classic chain"). The plugin then calls the legacy Plaud MCP tools `list_files`, `get_note` and `get_transcript` on the hosted MCP endpoint (`POST /mcp`, JSON-RPC over stateless Streamable HTTP), and keeps using them for the rest of the session. If you upgrade your Plaud account later, reconnect so the plugin switches back to V2.
- All requests go through Obsidian's `requestUrl`, which works on mobile and isn't subject to CORS.

Access and refresh tokens are stored in this plugin's `data.json` inside the vault (`.obsidian/plugins/plaud-meetings/`). If your vault syncs, the tokens sync with it. Use **Disconnect** to revoke them.

## Setup

1. Install the plugin (see Development below).
2. Go to **Settings → Plaud Meetings → Connect** and approve access in the browser that opens. You'll be brought back to Obsidian.
3. Open a daily note and run **Plaud Meetings: Import meetings into this daily note** from the command palette, or tap the 🎙 ribbon icon.

## Settings

| Setting | Default | |
|---|---|---|
| Summaries folder | `3 Resources/AI Summaries` | `YYYY/MM-MMMM/DD` subfolders are created under it |
| Meetings heading | `📆 Meetings` | Emoji and punctuation are ignored when matching |
| Link label | `AI Summary` | |
| Daily note date format | *(from Daily Notes)* | Moment format of the file name, e.g. `YYYY-MMM-DD` |
| Include transcript | off | Adds the full transcript below the summary |
| Verbose logging | off | Also logs every Plaud API call with status and timing |

## Troubleshooting

**Settings → Plaud Meetings → Recent log** shows the plugin's latest activity, newest at the bottom, and updates live. It records each import step, every error (with Plaud's error code, HTTP status and request ID when present), and sign-in and token-refresh events. **Copy** puts it on the clipboard and **Clear** empties it.

The log keeps its last 500 lines in `.obsidian/plugins/plaud-meetings/debug.log`, so it survives restarts and works on mobile. Tokens and OAuth codes are masked before anything is written. Turn on **Verbose logging** to also record every successful API call when you're chasing an intermittent problem.

## Development

```bash
npm install
npm run dev      # watch build → main.js
npm run build    # type-check + build
```

To try it in a vault, copy or symlink `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/plaud-meetings/`, then enable it under Community plugins. To get it onto mobile, sync that plugin folder with your vault.

Source layout:

- `src/auth.ts`: OAuth (PKCE, client registration, refresh, revoke)
- `src/plaud.ts`: Plaud V2 read API client
- `src/dailyNote.ts`: daily-note date detection
- `src/capture.ts`: saving summary notes (ported from the Templater script)
- `src/insert.ts`: inserting entries into the Meetings section
- `src/modal.ts`: recording picker
- `src/logger.ts`: persistent log shown in settings (with token masking)

## Releasing

`main` only accepts changes through pull requests, so the release workflow doesn't bump versions itself:

1. In a PR, set the new version in `manifest.json` and `package.json`, and add it to `versions.json` (mapped to `minAppVersion`). Merge it.
2. Run the **Release** workflow from the Actions tab. It checks that the three files agree and that the version hasn't been released yet, builds, and publishes a GitHub release with `main.js`, `manifest.json` and `styles.css` attached.

To install with [BRAT](https://github.com/TfTHacker/obsidian42-brat), use **Add Beta plugin** with `https://github.com/Base2Labs/obsidian-plaud-meetings`.
