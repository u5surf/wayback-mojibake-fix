// The popup. Shows the detection result and lets the user override it when
// detection got it wrong.
//
// The message reaches every frame of the target tab, but only frames that are
// candidates answer (content.js state.eligible). The first answer wins.

'use strict';

// Firefox returns promises from browser.*, Chrome from chrome.*.
// (Firefox's chrome.* is callback-style, so it is not used here.)
const api = globalThis.browser ?? globalThis.chrome;

const REASONS = {
  forced: '手動指定',
  empty: '中身が空',
  'escape-sequence': 'エスケープシーケンスから確定',
  'valid-utf8': 'UTF-8 として妥当',
  meta: 'ページ内の宣言',
  hint: 'Wayback のヒント',
  fallback: '判定不能のため既定値',
};

const WAYBACK_ORIGIN = '*://web.archive.org/*';

const statusEl = document.getElementById('status');
const buttons = [...document.querySelectorAll('button[data-enc]')];
const toggleEl = document.getElementById('toggle');
const toggleLabelEl = document.getElementById('toggle-label');
const grantEl = document.getElementById('grant');
const reloadEl = document.getElementById('reload');

function describe(reason) {
  if (!reason) return '';
  if (reason.startsWith('heuristic')) {
    const score = reason.slice('heuristic('.length, -1);
    return `統計的な推定 (スコア ${score})`;
  }
  return REASONS[reason] || reason;
}

/**
 * Bring the on/off button in line with the state.
 * Hidden on pages where switching would not change anything (no conversion
 * needed, detection failed).
 */
function renderToggle(res) {
  const usable = Boolean(res && res.convertible);
  toggleEl.hidden = !usable;
  if (!usable) return;
  toggleEl.setAttribute('aria-pressed', String(res.applied));
  toggleLabelEl.textContent = res.applied ? '変換 ON' : '変換 OFF';
}

/**
 * Pages that were already broken when they were archived.
 * Saying so beats a silent no-op, which is indistinguishable from the
 * extension being broken.
 */
function renderDamaged(res) {
  buttons.forEach((b) => (b.disabled = true));
  statusEl.innerHTML = '';
  const line = document.createElement('span');
  line.textContent = '保存された時点で既に壊れています';
  statusEl.append(line);
  const sub = document.createElement('span');
  sub.className = 'reason';
  sub.textContent = `復元できない文字が ${res.damageCount} 個 (U+FFFD)。元のバイト列が残っていないため、どの文字コードで読み直しても戻せません。`;
  statusEl.append(sub);
}

function render(res) {
  renderToggle(res);

  if (res && res.damaged) return renderDamaged(res);

  if (!res || !res.encoding) {
    statusEl.textContent = 'このページに直すところはありません。';
    return;
  }
  if (res.convertible && !res.applied) {
    // Just switched off. What the page looks like now is more useful here than
    // the detection result.
    statusEl.innerHTML = '';
    const line = document.createElement('span');
    line.textContent = 'ブラウザ本来の表示 (未変換)';
    statusEl.append(line);
    const sub = document.createElement('span');
    sub.className = 'reason';
    sub.textContent = `ON で ${res.encoding} として読み直します`;
    statusEl.append(sub);
    return;
  }
  const verb = res.applied ? '変換しました' : '変換は不要でした';
  statusEl.innerHTML = '';
  const line = document.createElement('span');
  line.append(document.createTextNode(`${verb}: `));
  const strong = document.createElement('strong');
  strong.textContent = res.encoding;
  line.append(strong);
  statusEl.append(line);

  const reason = describe(res.reason);
  if (reason) {
    const sub = document.createElement('span');
    sub.className = 'reason';
    sub.textContent = reason;
    statusEl.append(sub);
  }
}

function disable(message, detail) {
  statusEl.innerHTML = '';
  const line = document.createElement('span');
  line.textContent = message;
  statusEl.append(line);
  if (detail) {
    const sub = document.createElement('span');
    sub.className = 'reason';
    sub.textContent = detail;
    statusEl.append(sub);
  }
  buttons.forEach((b) => (b.disabled = true));
  toggleEl.hidden = true;
}

/** Freeze the buttons while a request is in flight, so state cannot drift. */
function setBusy(busy) {
  buttons.forEach((b) => (b.disabled = busy));
  toggleEl.disabled = busy;
}

/**
 * Chrome grants host permissions at install time, so this is always true
 * there. Firefox MV3 treats them as optional and can leave an install without
 * access to web.archive.org, where the content script never runs and the
 * popup would otherwise report "nothing to fix" on a page it was never
 * allowed to read.
 */
async function hasHostPermission() {
  if (!api.permissions || !api.permissions.contains) return true;
  try {
    return await api.permissions.contains({ origins: [WAYBACK_ORIGIN] });
  } catch {
    return true;
  }
}

/** Offer to ask for the missing permission. Requires a user gesture. */
function askPermission(tab) {
  disable('web.archive.org を読む権限がありません。');
  grantEl.hidden = false;
  grantEl.addEventListener('click', async () => {
    if (!(await api.permissions.request({ origins: [WAYBACK_ORIGIN] }))) return;
    grantEl.hidden = true;
    // The content script only runs on load, so the page has to come back.
    try {
      await api.tabs.reload(tab.id);
      window.close();
    } catch {
      statusEl.textContent = '許可しました。ページを再読み込みしてください。';
    }
  });
}

/**
 * Is the content script present in this tab at all?
 *
 * Sent to the top frame only, which always matches when injection happened.
 * Unlike 'status', a ping is answered by frames that are not candidates too,
 * so no answer means the script is genuinely absent.
 */
async function contentScriptAlive(tabId) {
  const res = await api.tabs
    .sendMessage(tabId, { type: 'ping' }, { frameId: 0 })
    .catch(() => null);
  return Boolean(res && res.alive);
}

/**
 * Content scripts only run on load. Installing the extension, or granting it
 * access, while the page is already open leaves the tab without one, and
 * every frame stays silent -- which is indistinguishable from a page that
 * needs no fixing unless the popup says so. Offer the reload instead of
 * claiming there is nothing to fix on a page that is visibly garbled.
 */
function askReload(tab) {
  disable(
    'このタブでは拡張がまだ動いていません。',
    'ページを開いた後に拡張を入れた (または権限を許可した) 場合、読み込み直すまで動きません。'
  );
  reloadEl.hidden = false;
  reloadEl.addEventListener('click', async () => {
    try {
      await api.tabs.reload(tab.id);
      window.close();
    } catch {
      statusEl.textContent = 'ページを再読み込みしてください。';
    }
  });
}

async function activeTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function send(tabId, message) {
  // Rejects when no frame answers at all. That is not an error, so swallow it.
  return api.tabs.sendMessage(tabId, message).catch(() => null);
}

async function init() {
  const tab = await activeTab();
  if (!tab || !tab.id) return disable('タブを取得できませんでした。');
  if (!/^https?:\/\/web\.archive\.org\/web\//.test(tab.url || '')) {
    return disable('Wayback Machine の再生ページで使ってください。');
  }

  const status = await send(tab.id, { type: 'status' });
  // No answer can mean three very different things: nothing to fix here, no
  // permission to look at all, or no content script in this tab yet. Only the
  // last two are worth acting on, and only the first one is really "nothing
  // to fix", so they must not share a message.
  if (!status) {
    if (!(await hasHostPermission())) return askPermission(tab);
    if (!(await contentScriptAlive(tab.id))) return askReload(tab);
  }
  render(status);

  // Send the desired state, not a flip. On frameset pages several frames
  // respond, and letting each flip on its own would drift them out of sync.
  toggleEl.addEventListener('click', async () => {
    const enabled = toggleEl.getAttribute('aria-pressed') !== 'true';
    setBusy(true);
    render(await send(tab.id, { type: 'setEnabled', enabled }));
    setBusy(false);
  });

  for (const button of buttons) {
    button.addEventListener('click', async () => {
      setBusy(true);
      const res = await send(tab.id, {
        type: 'force',
        encoding: button.dataset.enc,
      });
      render(res);
      setBusy(false);
    });
  }
}

init();
