/* DshChromeBridge — MV3 service worker.
 *
 * Lifecycle: Chrome may suspend the service worker after ~30 s of inactivity.
 * To stay responsive we combine:
 *   - a setInterval polling loop (settings.pollMs, default 1.5 s) while the worker lives;
 *   - a chrome.alarms alarm (30 s minimum) that restarts polling after suspension;
 *   - a "poll-now" message sent by the popup.
 * Jobs are processed sequentially through a queue.
 * The popup can pause the relay (relayEnabled=false in chrome.storage.local):
 * polling then stops, the alarm is cleared, and jobs queue on the bridge.
 * The popup toggles the browser session used by job tabs (userCookies):
 * off (default) opens them in incognito, on reuses the normal session.
 * Job tabs are kept for reuse instead of closing after every job. The popup
 * toggles their auto-close (autoCloseIdleTabs, default on): when enabled a
 * tab closes on its own after IDLE_CLOSE_MS (60 s) without a new job. Each
 * agent tab carries an in-page panel listing the agent page history (with
 * per-entry delete); the popup shows the same history and the same delete.
 */

const DEFAULT_SETTINGS = {
  bridgeUrl: 'http://127.0.0.1:7788',
  token: '',
  pollMs: 1500,
  relayEnabled: true,
  // Off (default): job tabs open in incognito. On: normal browser session.
  userCookies: false,
  // On (default): idle agent tabs close after IDLE_CLOSE_MS without a job.
  autoCloseIdleTabs: true,
};

const DDG_HTML_ENDPOINT = 'https://html.duckduckgo.com/html/?q=';

// Agent-tab lifecycle: one reusable tab per session regime, badged with the
// agent page history, closed by the janitor after IDLE_CLOSE_MS without a new
// job while settings.autoCloseIdleTabs is on.
const IDLE_CLOSE_MS = 60000;
const HISTORY_LIMIT = 50;

let settings = { ...DEFAULT_SETTINGS };
const queue = [];
let pumping = false;
let pollTimer = null;
// tabId -> { regime: 'incognito'|'normal', windowId, lastUsed }
const agentTabs = new Map();
// Agent page history, newest first: { id, url, title, ts } (mirrored in storage).
let history = [];
// Last dragged position of the in-page panel, in page CSS pixels (persisted).
let badgePos = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function authHeaders() {
  const h = { 'content-type': 'application/json' };
  if (settings.token) h['x-bridge-token'] = settings.token;
  return h;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  settings = { ...DEFAULT_SETTINGS, ...stored };
  if (typeof settings.pollMs !== 'number' || settings.pollMs < 500) settings.pollMs = DEFAULT_SETTINGS.pollMs;
  if (typeof settings.autoCloseIdleTabs !== 'boolean') settings.autoCloseIdleTabs = DEFAULT_SETTINGS.autoCloseIdleTabs;
  if (!/^https?:\/\//.test(settings.bridgeUrl || '')) settings.bridgeUrl = DEFAULT_SETTINGS.bridgeUrl;
  settings.bridgeUrl = String(settings.bridgeUrl).replace(/\/+$/, '');
}

async function bridgeFetch(path, init) {
  const res = await fetch(settings.bridgeUrl + path, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`bridge HTTP ${res.status} on ${path} ${text.slice(0, 200)}`);
  }
  return res.json();
}

function buildUrl(spec) {
  if (spec.mode === 'ddg') {
    if (!spec.query) throw new Error('empty query');
    return DDG_HTML_ENDPOINT + encodeURIComponent(spec.query);
  }
  const u = new URL(spec.url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('unsupported protocol: ' + u.protocol);
  return u.href;
}

/**
 * Waits for the tab to finish loading; detects Chrome error pages.
 * fromUrl (reuse navigation): first waits until the tab actually starts
 * navigating (URL change or status leaving 'complete'), so a still-loaded
 * old page is not mistaken for the new one.
 */
async function waitForLoad(tabId, timeoutMs, fromUrl) {
  const deadline = Date.now() + timeoutMs;
  if (fromUrl) {
    for (;;) {
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        throw new Error('tab closed while loading');
      }
      const started =
        (tab.url && tab.url !== fromUrl) ||
        (tab.url && tab.url.startsWith('chrome-error://')) ||
        tab.status !== 'complete';
      if (started) break;
      if (Date.now() > deadline) throw new Error('timeout waiting for navigation to start');
      await sleep(150);
    }
  }
  for (;;) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error('tab closed while loading');
    }
    if (tab.url && tab.url.startsWith('chrome-error://')) {
      throw new Error('navigation error: ' + (tab.url.split('?')[1] || 'page unreachable'));
    }
    if (tab.status === 'complete') return tab;
    if (Date.now() > deadline) throw new Error('timeout waiting for page load');
    await sleep(200);
  }
}

/** Session regime for job tabs: incognito unless userCookies is on. */
function currentRegime() {
  return settings.userCookies !== true ? 'incognito' : 'normal';
}

async function tabAlive(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

/** Live agent tab of the given regime, if any (reuse candidate). */
function findReusableTab(regime) {
  for (const [tabId, entry] of agentTabs) {
    if (entry.regime === regime) return tabId;
  }
  return null;
}

/** Standalone (injected): mounts the in-page history panel; header drags it,
 *  each row's × deletes its entry. */
function mountAgentBadge(entries, savedPos) {
  const old = document.getElementById('dshcb-badge');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.id = 'dshcb-badge';

  const head = document.createElement('div');
  head.className = 'dshcb-head';
  head.title = 'Drag to move this panel';
  const img = document.createElement('img');
  img.src = chrome.runtime.getURL('icon48.png'); // web-accessible per manifest
  img.alt = 'DshChromeBridge';
  const title = document.createElement('span');
  title.textContent = 'DshChromeBridge — agent pages';
  head.appendChild(img);
  head.appendChild(title);
  wrap.appendChild(head);

  // Dragging: the header is the grab handle; the position is reported back to
  // the worker so every later injection (and every other agent tab) reuses it.
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = wrap.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    wrap.style.left = rect.left + 'px';
    wrap.style.top = rect.top + 'px';
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
    document.body.style.userSelect = 'none';
    const onMove = (ev) => {
      const x = Math.max(0, Math.min(ev.clientX - offsetX, window.innerWidth - rect.width));
      const y = Math.max(0, Math.min(ev.clientY - offsetY, window.innerHeight - rect.height));
      wrap.style.left = x + 'px';
      wrap.style.top = y + 'px';
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.body.style.userSelect = '';
      try {
        chrome.runtime.sendMessage({
          type: 'agent-badge-position',
          x: parseFloat(wrap.style.left),
          y: parseFloat(wrap.style.top),
        });
      } catch {
        /* worker unreachable: position just won't persist */
      }
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });

  const list = document.createElement('div');
  list.className = 'dshcb-list';
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'dshcb-empty';
    empty.textContent = 'No pages visited yet.';
    list.appendChild(empty);
  }
  for (const item of entries) {
    const row = document.createElement('div');
    row.className = 'dshcb-row';
    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = item.url;
    link.textContent = item.title || item.url;
    const del = document.createElement('button');
    del.className = 'dshcb-del';
    del.textContent = '×';
    del.title = 'Remove this entry from the agent history';
    del.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'agent-history-delete', id: item.id });
      } catch {
        /* worker unreachable: entry removal is best effort */
      }
    });
    row.appendChild(link);
    row.appendChild(del);
    list.appendChild(row);
  }
  wrap.appendChild(list);
  document.documentElement.appendChild(wrap);

  // Restore a previously dragged position, clamped into the current viewport.
  if (savedPos && Number.isFinite(savedPos.x) && Number.isFinite(savedPos.y)) {
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
    const r = wrap.getBoundingClientRect();
    wrap.style.left = Math.max(0, Math.min(savedPos.x, window.innerWidth - r.width)) + 'px';
    wrap.style.top = Math.max(0, Math.min(savedPos.y, window.innerHeight - r.height)) + 'px';
  }
}

const BADGE_CSS = [
  '#dshcb-badge{position:fixed;right:12px;bottom:12px;z-index:2147483647;width:430px;max-width:calc(100vw - 24px);display:flex;flex-direction:column;background:#0d0f13;color:#e8e8e8;border:1px solid #3b82f6;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.55);font:14px/1.5 system-ui,-apple-system,sans-serif;overflow:hidden;}',
  '#dshcb-badge .dshcb-head{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#11141a;border-bottom:1px solid #1f2430;cursor:grab;user-select:none;}',
  '#dshcb-badge .dshcb-head img{width:26px;height:26px;border-radius:7px;flex:0 0 auto;}',
  '#dshcb-badge .dshcb-head span{font-weight:600;font-size:15px;}',
  '#dshcb-badge .dshcb-list{display:flex;flex-direction:column;max-height:320px;overflow-y:auto;}',
  '#dshcb-badge .dshcb-row{display:flex;align-items:center;gap:8px;padding:8px 14px;border-bottom:1px solid #161a22;}',
  '#dshcb-badge .dshcb-row:last-child{border-bottom:none;}',
  '#dshcb-badge .dshcb-row a{flex:1 1 auto;min-width:0;color:#93c5fd;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  '#dshcb-badge .dshcb-row a:hover{text-decoration:underline;}',
  '#dshcb-badge .dshcb-del{cursor:pointer;flex:0 0 auto;width:26px;height:26px;padding:0;border:1px solid #4b5563;border-radius:7px;background:transparent;color:#9ca3af;font:600 15px system-ui,sans-serif;line-height:1;}',
  '#dshcb-badge .dshcb-del:hover{border-color:#ef4444;color:#ef4444;}',
  '#dshcb-badge .dshcb-empty{padding:10px 14px;color:#9ca3af;}',
].join('\n');

/** Injects the panel stylesheet (every job: insertCSS does not survive
 *  navigations, so reused tabs get fresh CSS on each new document) and
 *  mounts the history panel. */
async function injectBadge(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, css: BADGE_CSS });
  } catch {
    /* CSS injection rejected: panel stays unstyled or absent */
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: mountAgentBadge,
      args: [historySnapshot(), badgePos],
    });
  } catch (e) {
    console.warn('[relay] badge injection skipped:', (e && e.message) || e);
  }
}

/** Copy of the history for injection into pages (serializable). */
function historySnapshot() {
  return history.map((h) => ({ id: h.id, url: h.url, title: h.title, ts: h.ts }));
}

async function persistHistory() {
  try {
    await chrome.storage.local.set({ agentHistory: history });
  } catch {
    /* storage write failed: badge and popup still see the in-memory copy */
  }
}

function persistBadgePos() {
  try {
    chrome.storage.local.set({ agentBadgePos: badgePos }).catch(() => {});
  } catch {
    /* position is cosmetic: ignore storage failures */
  }
}

/** Pushes a visited page into the history (newest first) and refreshes badges. */
async function recordHistory(entry) {
  history.unshift(entry);
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
  await persistHistory();
  await refreshBadges();
}

/** Re-mounts the panel (fresh history) on every live agent tab. */
async function refreshBadges() {
  for (const tabId of [...agentTabs.keys()]) {
    if (await tabAlive(tabId)) await injectBadge(tabId);
  }
}

async function loadHistory() {
  try {
    const stored = await chrome.storage.local.get(['agentHistory', 'agentBadgePos']);
    history = Array.isArray(stored.agentHistory) ? stored.agentHistory : [];
    const p = stored.agentBadgePos;
    badgePos = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
  } catch {
    history = [];
    badgePos = null;
  }
}

/** Closes agent tabs idle for more than IDLE_CLOSE_MS (while auto-close is on). */
async function janitor() {
  const now = Date.now();
  for (const [tabId, entry] of [...agentTabs]) {
    if (!(await tabAlive(tabId))) {
      agentTabs.delete(tabId);
      continue;
    }
    if (!settings.autoCloseIdleTabs) continue; // popup toggle off: keep tabs
    if (now - entry.lastUsed < IDLE_CLOSE_MS) continue;
    try {
      if (entry.regime === 'incognito') await chrome.windows.remove(entry.windowId);
      else await chrome.tabs.remove(tabId);
    } catch {
      /* already closed */
    }
    agentTabs.delete(tabId);
  }
}

/**
 * Function injected into the page (must be standalone: no references to
 * outer variables, serialized by chrome.scripting).
 * Waits for the optional selector, a settle delay, then extracts.
 */
async function pageExtract(spec) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const timeoutMs = Math.min(spec.timeoutMs || 30000, 90000);
  const deadline = Date.now() + timeoutMs;

  if (spec.waitSelector) {
    while (!document.querySelector(spec.waitSelector)) {
      if (Date.now() > deadline) break;
      await sleep(250);
    }
  }
  await sleep(spec.settleMs != null ? spec.settleMs : 800);

  const out = {
    title: document.title,
    finalUrl: location.href,
    captcha: false,
    results: [],
    text: '',
    html: '',
    description: '',
  };

  const bodyText =
    (document.body && (document.body.innerText || document.body.textContent)) || '';

  // DuckDuckGo anti-bot challenge detection ("Select all squares containing a duck")
  if (
    /Unfortunately,?\s*bots use DuckDuckGo too/i.test(bodyText) ||
    document.querySelector('img[src*="anomaly"], form[action*="anomaly"]')
  ) {
    out.captcha = true;
    out.text = bodyText.slice(0, 1500);
    return out;
  }

  // Structured extraction of DuckDuckGo results (html.duckduckgo.com/html/)
  const isDdg = /(^|\.)duckduckgo\.com$/.test(location.hostname);
  if (spec.mode === 'ddg' && isDdg) {
    // Result links are DDG redirects:
    // https://duckduckgo.com/l/?uddg=<encoded real url>&rut=<tracking token>
    // We decode uddg so the agent only receives the real URL.
    const cleanResultUrl = (href) => {
      try {
        const u = new URL(href, location.href);
        if (u.hostname === 'duckduckgo.com' && u.pathname === '/l/') {
          const real = u.searchParams.get('uddg');
          if (real) return real;
        }
        return u.href;
      } catch {
        return href;
      }
    };
    out.results = Array.from(document.querySelectorAll('.result__body'))
      .map((body) => {
        const a = body.querySelector('a.result__a');
        if (!a) return null;
        const s = body.querySelector('a.result__snippet');
        return {
          title: (a.innerText || a.textContent || '').trim(),
          url: cleanResultUrl(a.href),
          snippet: s ? (s.innerText || s.textContent || '').trim() : '',
        };
      })
      .filter(Boolean)
      .slice(0, 20);
  }

  const meta = document.querySelector('meta[name="description"]');
  out.description = meta ? meta.content : '';

  if (spec.extract === 'html') {
    out.html = (document.documentElement.outerHTML || '').slice(0, 4000000);
  } else {
    out.text = bodyText.replace(/\n{3,}/g, '\n\n').slice(0, 1000000);
  }
  return out;
}

/**
 * Tab screenshot: captureVisibleTab only captures the active tab, so the job
 * tab is briefly brought to the front ("flash"). The tab stays open afterwards
 * (the janitor closes it once idle when auto-close is enabled).
 */
async function captureTabScreenshot(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const winId = tab.windowId;
  await chrome.tabs.update(tabId, { active: true });
  try {
    await chrome.windows.update(winId, { focused: true });
  } catch {
    /* window possibly minimized: try anyway */
  }
  await sleep(450); // give rendering time to catch up
  const dataUrl = await chrome.tabs.captureVisibleTab(winId, { format: 'png' });
  return String(dataUrl).replace(/^data:image\/png;base64,/, '');
}

async function postResult(id, payload) {
  await bridgeFetch(`/job/${encodeURIComponent(id)}/result`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
}

async function handleJob(job) {
  const { id, spec } = job;
  const regime = currentRegime();
  let entry = null;
  try {
    const url = buildUrl(spec);
    const timeoutMs = spec.timeoutMs || 30000;
    // userCookies off (default): private/incognito navigation; on: normal session.
    if (regime === 'incognito') {
      let allowed = true;
      try {
        allowed = Boolean(await chrome.extension.getIsAllowedIncognitoAccess());
      } catch {
        /* API unavailable: attempt the window anyway */
      }
      if (!allowed) {
        throw new Error(
          'incognito access not granted: enable "Allow in incognito" for DshChromeBridge (chrome://extensions) or turn "User cookies" on in the popup',
        );
      }
    }

    // Reuse instead of recreate: navigate the live agent tab of this regime
    // when there is one. Tabs therefore persist between jobs; the janitor
    // closes them only once idle (while auto-close is enabled).
    const reusableId = findReusableTab(regime);
    let tabId;
    if (reusableId != null && (await tabAlive(reusableId))) {
      const prevUrl = (await chrome.tabs.get(reusableId)).url;
      await chrome.tabs.update(reusableId, { url });
      entry = agentTabs.get(reusableId);
      tabId = reusableId;
      await waitForLoad(tabId, timeoutMs, prevUrl);
    } else {
      if (reusableId != null) agentTabs.delete(reusableId); // stale entry: prune
      let tab;
      let winId = null;
      try {
        if (regime === 'incognito') {
          // MV3: tabs.create has no `incognito` property; an incognito window
          // is the way to get a private tab.
          const win = await chrome.windows.create({
            url: [url],
            incognito: true,
            focused: false,
          });
          winId = win.id;
          tab = (win.tabs || [])[0];
          if (!tab) throw new Error('incognito window returned no tab');
        } else {
          tab = await chrome.tabs.create({ url, active: false });
        }
      } catch (e) {
        if (regime === 'incognito') {
          throw new Error(
            'incognito window rejected (' +
              ((e && e.message) || e) +
              '): enable "Allow in incognito" for this extension',
          );
        }
        throw e;
      }
      entry = {
        regime,
        windowId: winId != null ? winId : tab.windowId,
        lastUsed: Date.now(),
      };
      agentTabs.set(tab.id, entry);
      tabId = tab.id;
      await waitForLoad(tabId, timeoutMs);
    }
    entry.lastUsed = Date.now();
    await injectBadge(tabId);

    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageExtract,
      args: [spec],
    });
    if (!injection || injection.result == null) {
      throw new Error('extraction failed (protected page or tab closed)');
    }
    const data = injection.result;

    // Record the visited page in the shared history; recording also refreshes
    // the panel on every live agent tab (new entry included), which covers
    // reused tabs whose first injection raced the navigation commit.
    await recordHistory({
      id,
      url: data.finalUrl || url,
      title: data.captcha ? 'anti-bot challenge' : data.title || url,
      ts: Date.now(),
    });

    if (data.captcha) {
      await postResult(id, {
        ok: false,
        error: 'captcha_challenge',
        message:
          'anti-bot challenge encountered on ' +
          (data.finalUrl || url) +
          ' — solve it once in this browser, then resubmit the job.',
      });
      return;
    }

    let screenshot;
    if (spec.screenshot) {
      try {
        screenshot = await captureTabScreenshot(tabId);
      } catch (e) {
        console.warn('[relay] screenshot failed:', e);
      }
    }

    // Send the screenshot top-level, next to `data` — the bridge reads
    // `body.screenshot` (and, defensively, `body.data.screenshot`). Putting
    // it only on `data` used to lose it: sanitizeResult drops unknown
    // `data` fields, so the agent never got a file.
    await postResult(id, { ok: true, data, ...(screenshot ? { screenshot } : {}) });
  } catch (e) {
    console.error('[relay] job', id, 'failed:', e);
    try {
      await postResult(id, {
        ok: false,
        error: 'job_failed',
        message: String((e && e.message) || e),
      });
    } catch {
      /* bridge unreachable: the server will requeue the job */
    }
  }
  // No immediate close: the janitor closes the agent tab after IDLE_CLOSE_MS
  // of inactivity (no new job) while the popup's auto-close toggle is on.
}

function enqueue(job) {
  if (!job || !job.id || !job.spec) return;
  queue.push(job);
  pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try {
        await handleJob(job);
      } catch (e) {
        console.error('[relay] job', job && job.id, ':', e);
      }
    }
  } finally {
    pumping = false;
  }
}

async function pollOnce() {
  await janitor(); // runs even with the relay paused: idle tabs still close
  if (!settings.relayEnabled) return;
  try {
    // Send the extension token when configured: /jobs/pending requires
    // X-Bridge-Token whenever the bridge runs with BRIDGE_TOKEN. (postResult
    // already did; pollOnce used to call bridgeFetch bare and got 401.)
    const data = await bridgeFetch('/jobs/pending', { headers: authHeaders() });
    for (const job of data.jobs || []) enqueue(job);
  } catch {
    /* bridge unreachable: retry on the next tick */
  }
}

function startLoop() {
  // Relay disabled: stop polling and drop the wake-up alarm; queued jobs
  // stay pending on the bridge until the relay is started again.
  if (!settings.relayEnabled) {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    chrome.alarms.clear('relay-poll');
    return;
  }
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollOnce, settings.pollMs);
  chrome.alarms.create('relay-poll', { periodInMinutes: 0.5 });
  pollOnce();
}

// ---- Extension lifecycle ------------------------------------------------

chrome.runtime.onInstalled.addListener(() => startLoop());
chrome.runtime.onStartup.addListener(() => startLoop());

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'relay-poll') pollOnce();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'poll-now') {
    pollOnce()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }
  if (msg && msg.type === 'agent-history-delete') {
    // Badge/popup delete button: drop one history entry everywhere.
    const idx = history.findIndex((h) => h.id === msg.id);
    if (idx >= 0) {
      history.splice(idx, 1);
      persistHistory(); // fire-and-forget: response must stay synchronous
      refreshBadges();
    }
    sendResponse({ ok: idx >= 0 });
    return false;
  }
  if (msg && msg.type === 'agent-badge-position') {
    // In-page panel drag end: remember the position for later injections.
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      badgePos = { x, y };
      persistBadgePos();
    }
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    loadSettings().then(startLoop);
  }
});

Promise.all([loadHistory(), loadSettings()]).then(startLoop);