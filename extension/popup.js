/* DshChromeBridge popup: bridge status, relay on/off, configuration. */

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  bridgeUrl: 'http://127.0.0.1:7788',
  token: '',
  pollMs: 1500,
  relayEnabled: true,
  userCookies: false,
  autoCloseIdleTabs: true,
};

let settings = { ...DEFAULTS };

function headers() {
  const h = { 'content-type': 'application/json' };
  if (settings.token) h['x-bridge-token'] = settings.token;
  return h;
}

function baseUrl() {
  return String(settings.bridgeUrl || '').replace(/\/+$/, '');
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  settings = { ...DEFAULTS, ...stored };
  settings.relayEnabled = settings.relayEnabled !== false;
  settings.userCookies = settings.userCookies === true;
  settings.autoCloseIdleTabs = settings.autoCloseIdleTabs !== false;
  $('bridgeUrl').value = settings.bridgeUrl;
  $('token').value = settings.token || '';
  $('user-cookies').checked = settings.userCookies;
  $('auto-close').checked = settings.autoCloseIdleTabs;
  renderRelay();
  renderCookies();
  renderAutoClose();
  renderHistory();
}

/** True when Chrome lets this extension open/use incognito tabs. */
async function incognitoAllowed() {
  try {
    const api = chrome.extension && chrome.extension.getIsAllowedIncognitoAccess;
    if (typeof api !== 'function') return true; // API absent: assume granted
    return Boolean(await api.call(chrome.extension));
  } catch {
    return true;
  }
}

function renderCookies() {
  $('cookies-hint').textContent = settings.userCookies
    ? 'On: tabs reuse your normal browser session (cookies, logins).'
    : 'Off: tabs open in incognito — no cookies, history or logins.';
  const warn = $('incognito-warn');
  const btn = $('allow-incognito');
  if (settings.userCookies) {
    warn.hidden = true;
    btn.hidden = true;
    return;
  }
  incognitoAllowed().then((ok) => {
    warn.hidden = ok;
    btn.hidden = ok;
  });
}

function renderRelay() {
  const btn = $('relay-btn');
  btn.className = settings.relayEnabled ? 'on' : 'off';
  btn.textContent = settings.relayEnabled ? 'Stop relay' : 'Start relay';
  $('relay-hint').textContent = settings.relayEnabled
    ? `Polling the bridge every ${settings.pollMs} ms.`
    : 'Stopped — jobs queue on the bridge until you start it.';
}

function renderAutoClose() {
  $('autoclose-hint').textContent = settings.autoCloseIdleTabs
    ? 'On: agent tabs close on their own after 1 minute without a new job.'
    : 'Off: agent tabs stay open until you close them manually.';
}

/** Renders the shared agent history (same entries as the in-page badge). */
async function renderHistory() {
  const stored = await chrome.storage.local.get('agentHistory');
  const list = Array.isArray(stored.agentHistory) ? stored.agentHistory : [];
  $('hist-count').textContent = list.length ? `${list.length} ${list.length === 1 ? 'entry' : 'entries'}` : '';
  const box = $('history-list');
  box.textContent = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = 'No pages visited by the agent yet.';
    box.appendChild(empty);
    return;
  }
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    const a = document.createElement('a');
    a.href = item.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = item.url;
    a.textContent = item.title || item.url;
    const time = document.createElement('time');
    time.textContent = new Date(item.ts).toLocaleTimeString();
    const del = document.createElement('button');
    del.className = 'hist-del';
    del.textContent = '×';
    del.title = 'Remove this entry';
    del.addEventListener('click', async () => {
      await chrome.runtime
        .sendMessage({ type: 'agent-history-delete', id: item.id })
        .catch(() => {});
      // The worker persists the change; storage.onChanged re-renders anyway.
      renderHistory();
    });
    row.append(a, time, del);
    box.appendChild(row);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.agentHistory) renderHistory();
});

async function toggleRelay() {
  settings.relayEnabled = !settings.relayEnabled;
  await chrome.storage.local.set({ relayEnabled: settings.relayEnabled });
  renderRelay();
  // The service worker reacts to storage.onChanged; ask for an immediate
  // poll as well so a re-enable picks up queued jobs right away.
  if (settings.relayEnabled) {
    chrome.runtime.sendMessage({ type: 'poll-now' }).catch(() => {});
  }
}

async function refreshStatus() {
  const dot = $('dot');
  const title = $('status-title');
  const sub = $('status-sub');
  dot.className = 'dot';
  title.textContent = 'Checking bridge…';
  sub.textContent = baseUrl() || '(empty URL)';
  try {
    const res = await fetch(baseUrl() + '/health', { headers: headers() });
    const h = await res.json();
    dot.className = 'dot ok';
    title.textContent = 'Bridge reachable';
    sub.textContent = `v${h.version} · pending ${h.pending} · running ${h.claimed} · done ${h.done}${h.extensionAuth ? ' · extension token active' : ''}`;
  } catch {
    dot.className = 'dot ko';
    title.textContent = 'Bridge unreachable';
    sub.textContent = baseUrl() || '(empty URL)';
  }
}

async function save() {
  settings.bridgeUrl = $('bridgeUrl').value.trim() || DEFAULTS.bridgeUrl;
  settings.token = $('token').value.trim();
  await chrome.storage.local.set({
    bridgeUrl: settings.bridgeUrl,
    token: settings.token,
  });
  // The service worker reloads its settings via storage.onChanged.
  await refreshStatus();
}

$('relay-btn').addEventListener('click', toggleRelay);
$('save').addEventListener('click', save);
$('user-cookies').addEventListener('change', async (e) => {
  settings.userCookies = e.target.checked;
  await chrome.storage.local.set({ userCookies: settings.userCookies });
  renderCookies();
});
$('auto-close').addEventListener('change', async (e) => {
  settings.autoCloseIdleTabs = e.target.checked;
  await chrome.storage.local.set({ autoCloseIdleTabs: settings.autoCloseIdleTabs });
  renderAutoClose();
});
$('allow-incognito').addEventListener('click', async () => {
  try {
    const api = chrome.extension && chrome.extension.setIsAllowedIncognitoAccess;
    if (typeof api !== 'function') throw new Error('API unavailable');
    await api.call(chrome.extension, true);
  } catch {
    // Last resort: let the user flip the switch on the extensions page.
    chrome.tabs.create({ url: 'chrome://extensions' }).catch(() => {});
    return;
  }
  renderCookies();
});

loadSettings().then(() => {
  refreshStatus();
  chrome.runtime.sendMessage({ type: 'poll-now' }).catch(() => {});
});