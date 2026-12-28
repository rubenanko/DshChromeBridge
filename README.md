<p align="center"><img src="extension/icon.png" alt="DshChromeBridge logo" width="240"></p>

# DshChromeBridge

Works around search-engine bot blocking (DuckDuckGo/Google captchas, etc.) by
**running the searches in the user's real browser** (instead of from a datacenter
server), then sending the extracted text/HTML — and optionally a screenshot — back
to the agent.

> **Note**: the bridge server and its CLI now live in the
> [dsh-chrome-bridge-plugin](../dsh-chrome-bridge-plugin) repository (`bridge/`),
> so the DSH plugin is self-contained. This repository holds the Chrome
> extension. The two only share the HTTP job protocol.

## How it works

```
┌────────┐  POST /job        ┌──────────────┐  GET /jobs/pending   ┌─────────────────┐
│ Agent  │ ────────────────► │  HTTP bridge │ ◄──────────────────  │ Chrome extension │
│(plugin │  GET /job/:id     │ (server.mjs, │  POST /job/:id/result│ (real tabs)      │
│ or CLI)│                   │  bundled)    │  ───────────────────► └─────────────────┘
└────────┘                   └──────────────┘        residential IP, cookies,
     ▲                         result                 real fingerprint → no captcha
     └─────────────────────────┘
```

- **The bridge** (`dsh-chrome-bridge-plugin/bridge/server.mjs`) is a small
  dependency-free HTTP server keeping an in-memory job queue. It runs wherever
  the agent runs, and the DSH plugin auto-starts it.
- **The extension** (`extension/`) polls the bridge, opens a tab in the user's browser,
  waits for the page to load, extracts the content (structured results for DuckDuckGo,
  text/HTML for any page), captures a screenshot when asked, then posts the result
  (tab lifecycle: see below).
- **The CLI** (`dsh-chrome-bridge-plugin/bridge/search.mjs`) is an alternative
  interface for any agent or script: it submits the job, waits, and prints the
  result (or writes the screenshot / raw HTML to disk).

## Installation

### 1. The bridge

The bridge ships with the DSH plugin (see
[dsh-chrome-bridge-plugin](../dsh-chrome-bridge-plugin/README.md#the-bundled-bridge)).
It is auto-started at DSH profile startup, or run it by hand:

```bash
# DSH_TOKEN is mandatory (the bridge refuses to start without it):
# the plugin generates one per instance, but for a manual launch generate
# one yourself and keep it for the DSH-side client (CLI / plugin):
DSH_TOKEN=$(openssl rand -hex 32) node dsh-chrome-bridge-plugin/bridge/server.mjs
# optional: also require a token from the extension:
DSH_TOKEN=$(openssl rand -hex 32) BRIDGE_PORT=7788 BRIDGE_TOKEN=a-long-secret node dsh-chrome-bridge-plugin/bridge/server.mjs
```

By default it listens on `127.0.0.1:7788` (local only).

### 2. The Chrome extension

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. **Load unpacked** → select the `DshChromeBridge/extension` folder.
4. Click the extension icon: the status should read "Bridge reachable".
   The bridge URL and token are configured there (defaults: `http://127.0.0.1:7788`,
   no token).
5. The popup also has a **Start/Stop relay** button: while the relay is stopped the
   extension stops polling the bridge, and jobs simply queue there until you start it
   again.
6. The **User cookies** toggle (off by default) picks the browser session used for job
   tabs: off → tabs open in incognito (no cookies, history or logins); on → tabs reuse
   your normal session. While it is off Chrome needs "Allow in incognito" for this
   extension — the popup shows a warning and an **Allow in incognito** button when that
   is missing.

> Permissions requested: `tabs`, `scripting`, `storage`, `alarms` + `<all_urls>`.
> This is inherent to the approach: the extension reads arbitrary web pages in your
> browser. The bridge itself exposes nothing beyond your machine unless you configure
> it to (see below).

### 3. Using it from the agent

The DSH plugin (`dsh-chrome-bridge-plugin`) exposes the relay as the
`chrome_search` / `chrome_fetch` tools. Any other agent or script can use the
bundled CLI instead (examples and full option list:
[dsh-chrome-bridge-plugin README](../dsh-chrome-bridge-plugin/README.md#the-bundled-bridge)):

```bash
node dsh-chrome-bridge-plugin/bridge/search.mjs ddg "ECB monetary policy 2026"
node dsh-chrome-bridge-plugin/bridge/search.mjs url "https://example.com/article"
```

Exit codes: `0` success · `1` generic error · `2` **anti-bot challenge** (see below).

## Agent tab lifecycle

Job tabs are **not** closed immediately after a job:

- **Reuse** — the extension keeps one agent tab per session regime (incognito while
  *User cookies* is off, normal tab when it is on). The next job navigates that tab
  instead of opening a new one.
- **Auto-close toggle** — the popup's **Auto-close idle tabs** switch (on by default)
  controls whether idle tabs close on their own: when on, a tab closes after
  **1 minute without a new job** (inactivity = no tool call reusing it); when off,
  tabs stay open until you close them manually.
- **In-page history panel** — each agent tab shows a large panel in the
  bottom-right corner (whale logo + "DshChromeBridge — agent pages") listing the
  pages the agent visited, newest first, each with a **×** button that deletes the
  entry. **Drag the header** to move the panel anywhere on the page; the position
  is remembered for later jobs and pages. The panel refreshes live on every job.
- **Popup history** — the popup shows the same history (title, time, link, **×**
  delete). Both views stay in sync through `chrome.storage.local`.

## Troubleshooting

### "Anti-bot challenge encountered" (exit code 2)

Even in a real browser, a captcha can appear (suspicious activity, VPN, first
connection from a "cold" IP). The fix: **open the page once manually in Chrome and
solve the challenge**. The unblocking cookie persists and subsequent jobs go through
without intervention. That is the price — and the limit — of the approach.

### The job stays "pending" / timeout

- Is the extension enabled? Click its icon → bridge status.
- The MV3 service worker can be suspended by Chrome; an alarm (30 s) restarts polling,
  so latency can rise to ~30 s after a long idle period. Opening the popup triggers an
  immediate poll.
- Check the service worker logs: `chrome://extensions` → "service worker" (inspect)
  → console.

### The agent runs on a different machine than the browser

The bridge must then be reachable from the browser:

```bash
DSH_TOKEN=$(openssl rand -hex 32) BRIDGE_HOST=0.0.0.0 BRIDGE_TOKEN=a-long-secret node dsh-chrome-bridge-plugin/bridge/server.mjs
```

Then fill in that address + extension token in the extension popup, and give
the `DSH_TOKEN` to the DSH side (`--dsh-token` / `DSH_TOKEN` env in the CLI,
or the same value in the DSH process environment for the plugin). The two
tokens are independent: the extension token never authorizes DSH operations
and vice versa. **Never expose the bridge without tokens**: anyone reaching
the port could force navigations in your browser. Residual risk: with no
`BRIDGE_TOKEN`, any local process can claim jobs and post fake results —
set one whenever the bridge is reachable beyond a single local user.

### Testing without Chrome

```bash
DSH_TOKEN=$(openssl rand -hex 32) node dsh-chrome-bridge-plugin/bridge/server.mjs &  # terminal 1
node dsh-chrome-bridge-plugin/bridge/fake-extension.mjs &  # terminal 2: simulates the extension
DSH_TOKEN=$DSH_TOKEN node dsh-chrome-bridge-plugin/bridge/search.mjs ddg test   # terminal 3: 3 fake results
DSH_TOKEN=$DSH_TOKEN node dsh-chrome-bridge-plugin/bridge/search.mjs ddg captcha-test  # exit code 2 (simulated captcha)
```

## Implementation details

- **DuckDuckGo**: the extension targets `html.duckduckgo.com/html/` (light version,
  simple HTML) and parses `.result__body` / `a.result__a` / `a.result__snippet`.
  Result URLs are DDG redirects (`/l/?uddg=...`); the `uddg` parameter is decoded so
  the agent receives the real target URL. Challenge detection relies on the
  "Unfortunately, bots use DuckDuckGo too" text and the `anomaly` images.
- **Rate limiting**: no bursts are added on the extension side — jobs are processed
  **sequentially**, one at a time, which keeps you under anomaly-detection thresholds
  for typical agent usage. If you run dozens of searches per minute, add pauses on the
  agent side.
- **Screenshot**: `chrome.tabs.captureVisibleTab` only captures the active tab; the job
  tab is therefore briefly brought to the front ("flash"), then closed. It is intrusive
  but harmless; the `--screenshot` option stays opt-in.
- **Bridge security**: bound to loopback by default; DSH operations always
  require a per-instance `DSH_TOKEN` (generated by the plugin, never logged
  or written to disk), extension polling/result posting require
  `BRIDGE_TOKEN` only when configured; bounded payload sizes (32 MB), jobs
  purged after 10 min, stale claims (> 2 min without result) requeued.
- **Zero dependencies**: Node ≥ 18 (native fetch); no `npm install` needed.

## Tree

```
DshChromeBridge/
├── README.md
└── extension/
    ├── manifest.json       # MV3
    ├── background.js       # service worker: polling, job tabs (reuse/badge), extraction, screenshot
    ├── popup.html          # dark popup: status, relay on/off, cookies & auto-close toggles, agent history, configuration
    ├── popup.js
    ├── icon.png            # source logo (3:2, transparent)
    └── icon16.png / icon48.png / icon128.png  # square icons derived from it
```

The bridge and its CLI live in [dsh-chrome-bridge-plugin](../dsh-chrome-bridge-plugin)
(`bridge/server.mjs`, `bridge/search.mjs`, `bridge/fake-extension.mjs`).