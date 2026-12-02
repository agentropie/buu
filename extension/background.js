// buu extension: service worker. Talks to the native host over one native port.
// The host sends JSON-RPC requests {id, method, params}. We answer {id, result} or {id, error}.
// We send events as {event, ...}.

const HOST = 'dev.agentropy.buu';
// Search installs this marker before evaluating the worker. Its debugger methods are stubs.
const cdp = globalThis.__searchShim !== true;
const BACKOFF_MS = [1000, 2000, 5000, 10000];
const HEALTHY_MS = 5000; // a port that lived this long counts as a healthy connection
const GROUP_COLORS = ['blue', 'cyan', 'green', 'orange', 'pink', 'purple', 'yellow', 'red'];

/** @type {chrome.runtime.Port | null} */
let port = null;
let attempt = 0;
let retryTimer = null;

// session name -> { agent: number[], claimed: number[], groupId: number | null }
let sessions = {};
// tab ids with our debugger attached
const attached = new Set();
// Tabs that got CDP commands from a client. A new client must not inherit their enabled domains.
const used = new Set();
let instanceId = '';
// Tabs the user lent by a toolbar click. Kept in storage.session.
const lent = new Set();
// Sessions that run a `buu js` call now. Their claimed tabs show RUN.
const running = new Set();
// tabId -> { message, session }. A handoff waits for the user in that tab.
const handoffs = new Map();
const liteNavigations = new Map();
const liteCaptureWatchers = new Set();
let globalColor = '#9a6700';

function log(...args) {
  console.log('[buu]', ...args);
  send({ event: 'log', message: args.map((a) => (typeof a === 'string' ? a : String(a?.message ?? JSON.stringify(a)))).join(' ') });
}

// ---------- state ----------

const ready = (async () => {
  const local = await chrome.storage.local.get('instanceId');
  instanceId = local.instanceId;
  if (!instanceId) {
    instanceId = crypto.randomUUID().replaceAll('-', '');
    await chrome.storage.local.set({ instanceId });
  }
  const stored = await chrome.storage.session.get('sessions');
  sessions = stored.sessions ?? {};
  for (const id of (await chrome.storage.session.get('lent')).lent ?? []) lent.add(id);
  // After a worker restart, debugger sessions of our tabs stay attached.
  const targets = cdp ? await chrome.debugger.getTargets() : [];
  const mine = new Set(Object.values(sessions).flatMap((s) => [...s.agent, ...s.claimed]));
  for (const t of targets) {
    if (t.attached && t.tabId !== undefined && mine.has(t.tabId)) {
      attached.add(t.tabId);
      used.add(t.tabId);
    }
  }
  for (const id of [...lent, ...mine]) refreshBadge(id);
  // The handoffs died with the old worker. Remove the cards they left in the pages.
  for (const id of mine) inCardWorld(id, cardRemove).catch(() => {});
})();

function save() {
  return chrome.storage.session.set({ sessions });
}

function saveLent() {
  return chrome.storage.session.set({ lent: [...lent] });
}

function claimedBy(tabId) {
  return Object.entries(sessions).find(([, s]) => s.claimed.includes(tabId))?.[0];
}

function sessionOf(tabId) {
  for (const [name, s] of Object.entries(sessions)) {
    if (s.agent.includes(tabId) || s.claimed.includes(tabId)) return name;
  }
  return undefined;
}

function isAgentTab(tabId) {
  return Object.values(sessions).some((s) => s.agent.includes(tabId));
}

function ensureSession(name) {
  return (sessions[name] ??= { agent: [], claimed: [], groupId: null });
}

// ---------- action icon ----------

function setState(state, detail) {
  const map = {
    connected: ['on', '#1a7f37', 'buu: connected'],
    connecting: ['...', '#9a6700', 'buu: connecting'],
    reconnecting: ['...', '#9a6700', 'buu: reconnecting'],
    error: ['!', '#cf222e', `buu: error${detail ? ` (${detail})` : ''}`],
  };
  const [text, color, title] = map[state];
  globalColor = color;
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setTitle({ title });
}

// Per-tab badge. It overrides the global badge on that tab only. No state: use the global badge.
function refreshBadge(tabId) {
  const owner = claimedBy(tabId);
  let text = null;
  let color = '#0969da';
  if (handoffs.has(tabId)) {
    text = 'WAIT';
    color = '#cf222e';
  } else if (owner && running.has(owner)) {
    text = 'RUN';
    color = '#bc4c00';
  } else if (owner || lent.has(tabId)) {
    text = 'ON';
    color = '#1a7f37';
  }
  // text null clears the tab value. Then the global badge shows again.
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: text ? color : globalColor }).catch(() => {});
}

// ---------- native port ----------

function send(msg) {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch (e) {
    console.log('[buu] postMessage failed', e); // not log(): log calls send
  }
}

function connect() {
  if (port) return;
  clearTimeout(retryTimer);
  let p;
  try {
    p = chrome.runtime.connectNative(HOST);
  } catch (e) {
    attempt++;
    setState('error', String(e?.message ?? e));
    scheduleRetry();
    return;
  }
  port = p;
  const startedAt = Date.now();
  let greeted = false;
  p.onMessage.addListener((msg) => {
    if (!greeted) {
      greeted = true;
      attempt = 0;
      setState('connected');
    }
    onHostMessage(msg);
  });
  p.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message;
    if (port === p) port = null;
    for (const id of [...handoffs.keys()]) void clearHandoff(id); // nobody waits for the user now
    running.clear(); // no call runs without the host
    for (const s of Object.values(sessions)) for (const id of s.claimed) refreshBadge(id);
    if (Date.now() - startedAt >= HEALTHY_MS) {
      // Host crash or browser-side restart. Reconnect at once. This starts a new host.
      attempt = 0;
      setState('reconnecting');
      connect();
    } else {
      attempt++;
      setState('error', err);
      scheduleRetry();
    }
  });
  setState('connecting');
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const delay = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)] ?? 10000;
  retryTimer = setTimeout(connect, delay);
}

chrome.alarms.create('buu-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'buu-keepalive' && !port) connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

async function onHostMessage(msg) {
  if (msg == null || msg.id === undefined) return;
  try {
    await ready;
    const handler = rpc[msg.method];
    if (!handler) throw new Error(`unknown method ${msg.method}`);
    const result = await handler(msg.params ?? {});
    send({ id: msg.id, result: result ?? null });
  } catch (e) {
    send({ id: msg.id, error: String(e?.message ?? e) });
  }
}

// ---------- tab helpers ----------

const BLOCKED = [
  /^chrome:\/\//i,
  /^chrome-extension:\/\//i,
  /^chrome-untrusted:\/\//i,
  /^devtools:\/\//i,
  /^https:\/\/chromewebstore\.google\.com(\/|$)/i,
  /^https:\/\/chrome\.google\.com\/webstore/i,
];

function checkUrl(url) {
  if (url && BLOCKED.some((re) => re.test(url))) {
    throw new Error(`buu refuses to touch this URL: ${url}`);
  }
}

async function attach(tabId) {
  if (!cdp || attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, '1.3');
  attached.add(tabId);
  if (isAgentTab(tabId)) {
    // A background tab must render. Without this, screenshots, rAF, and timers can stall.
    await chrome.debugger
      .sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch((e) => log('focus emulation failed', e));
  }
}

async function detach(tabId) {
  if (!cdp) return;
  attached.delete(tabId);
  used.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

async function canGroup() {
  return cdp || !!(await chrome.permissions?.contains?.({ permissions: ['tabGroups'] }).catch(() => false));
}

async function addToGroup(name, sess, tabId, windowId) {
  if (!cdp && !(await canGroup())) return;
  try {
    if (sess.groupId != null) {
      try {
        await chrome.tabGroups.get(sess.groupId);
        await chrome.tabs.group({ tabIds: [tabId], groupId: sess.groupId });
        return;
      } catch {}
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    let h = 0;
    for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    await chrome.tabGroups.update(groupId, { title: `buu \u00b7 ${name}`, color: GROUP_COLORS[h % GROUP_COLORS.length] });
    sess.groupId = groupId;
  } catch (e) {
    log('tab group failed (continuing without a group)', e);
  }
}

// Keep the session group out of the way. Skip it when the user looks at a tab of the group.
async function collapseGroup(sess) {
  if (sess.groupId == null || (!cdp && !(await canGroup()))) return;
  try {
    const looking = await chrome.tabs.query({ active: true, groupId: sess.groupId });
    if (looking.length) return;
    await chrome.tabGroups.update(sess.groupId, { collapsed: true });
  } catch (e) {
    log('collapse group failed (continuing)', e);
  }
}

async function sessionWindowId(sess) {
  for (const id of [...sess.agent, ...sess.claimed]) {
    try {
      return (await chrome.tabs.get(id)).windowId;
    } catch {}
  }
  try {
    return (await chrome.windows.getLastFocused()).id;
  } catch {
    return undefined;
  }
}

async function tabDetail(tabId, groupTitles) {
  try {
    const t = await chrome.tabs.get(tabId);
    return {
      id: t.id,
      title: t.title ?? '',
      url: t.url ?? t.pendingUrl ?? '',
      windowId: t.windowId,
      groupId: t.groupId ?? -1,
      groupTitle: groupTitles.get(t.groupId) ?? null,
    };
  } catch {
    return null;
  }
}

async function groupTitleMap() {
  const m = new Map();
  if (!cdp && !(await canGroup())) return m;
  try {
    for (const g of await chrome.tabGroups.query({})) m.set(g.id, g.title ?? '');
  } catch {}
  return m;
}

// ---------- toolbar click ----------

// One function for every toolbar click. The e2e test calls it through `test.toolbarClick`.
async function onToolbarClick(tab) {
  await ready;
  const tabId = tab.id;
  if (tabId === undefined) return;
  if (handoffs.has(tabId)) return await continueHandoff(tabId);
  if (isAgentTab(tabId)) return; // agent tabs have no toolbar action
  if (lent.has(tabId) || claimedBy(tabId)) return await takeBack(tabId);
  try {
    const t = await chrome.tabs.get(tabId);
    checkUrl(t.url ?? t.pendingUrl);
  } catch (e) {
    log('lend refused', e);
    return;
  }
  lent.add(tabId);
  await saveLent();
  refreshBadge(tabId);
}

// The user takes a lent or claimed tab back. Detach, leave the session, tell the host.
async function takeBack(tabId) {
  const owner = claimedBy(tabId);
  lent.delete(tabId);
  await saveLent();
  if (owner) {
    sessions[owner].claimed = sessions[owner].claimed.filter((i) => i !== tabId);
    if (!cdp) liteNavigations.get(tabId)?.finish(new Error('buu lite: the user took the tab back'));
    await detach(tabId);
    await save();
    send({ event: 'takenBack', tabId, session: owner });
  }
  refreshBadge(tabId);
}

chrome.action.onClicked.addListener((tab) => void onToolbarClick(tab));

// Chrome can reset tab badges on navigation. Apply them again.
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!cdp) liteNavigations.get(tabId)?.updated(info, tab);
  if (info.status === 'loading' || info.status === 'complete') refreshBadge(tabId);
  if (info.status === 'complete') void showCard(tabId); // a page load removes the card. Show it again.
});

// WebKit requires native listeners to be installed at worker startup.
if (!cdp) chrome.tabs.onActivated?.addListener((info) => {
  for (const watcher of liteCaptureWatchers) watcher(info);
});

// ---------- handoff ----------

// The card runs in the isolated world of the extension. Page scripts cannot reach it.
// It sits in a closed shadow root. It uses no innerHTML and no <style>, so page CSP and Trusted Types do not matter.
function cardInject(message) {
  const g = globalThis;
  if (g.__buuCard?.host.isConnected) {
    g.__buuCard.text.textContent = message;
    return;
  }
  const el = (tag, css, text) => {
    const e = document.createElement(tag);
    e.style.cssText = css;
    if (text) e.textContent = text;
    return e;
  };
  const host = document.createElement('div');
  host.style.cssText = 'all: initial; position: fixed; top: 16px; right: 16px; z-index: 2147483647;';
  host.popover = 'manual'; // the top layer. A page dialog or popover cannot cover the card.
  const root = host.attachShadow({ mode: 'closed' });
  const font = 'font: 14px/1.4 system-ui, sans-serif; color: #1f2328;';
  const card = el('div', `${font} width: 300px; box-sizing: border-box; padding: 14px; background: #fff; border: 2px solid #cf222e; border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.3);`);
  const title = el('div', 'font-weight: 700; margin-bottom: 2px;', 'buu needs you');
  const origin = el('div', 'font-size: 12px; color: #656d76; margin-bottom: 8px;', location.origin);
  const text = el('div', 'margin-bottom: 10px; white-space: pre-wrap;', message);
  const button = el('button', `${font} cursor: pointer; padding: 6px 14px; border: 0; border-radius: 6px; background: #1a7f37; color: #fff; font-weight: 600;`, 'Continue');
  button.addEventListener('click', (e) => {
    if (e.isTrusted) chrome.runtime.sendMessage({ type: 'buu-continue' });
  });
  card.append(title, origin, text, button);
  root.append(card);
  document.documentElement.append(host);
  try {
    host.showPopover();
  } catch {} // without the top layer the z-index still applies
  g.__buuCard = { host, text, button };
}

function cardRemove() {
  const g = globalThis;
  g.__buuCard?.host.remove();
  delete g.__buuCard;
}

function cardInfo() {
  const c = globalThis.__buuCard;
  if (!c?.host.isConnected) return null;
  const r = c.button.getBoundingClientRect();
  return { message: c.text.textContent, origin: location.origin, href: location.href, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
}

async function inCardWorld(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func, args });
  return res?.result;
}

async function showCard(tabId) {
  const h = handoffs.get(tabId);
  if (!h) return;
  try {
    await inCardWorld(tabId, cardInject, [h.message]);
  } catch (e) {
    log('handoff card failed (the badge and the toolbar still work)', e); // for example about:blank
  }
}

// The user must see the tab. This is the one place buu raises a tab. It never focuses the window.
async function revealTab(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (t.groupId !== undefined && t.groupId !== -1 && (cdp || await canGroup())) {
      await chrome.tabGroups.update(t.groupId, { collapsed: false }).catch(() => {});
    }
    await chrome.tabs.update(tabId, { active: true });
  } catch (e) {
    log('reveal tab failed', e);
  }
}

async function clearHandoff(tabId) {
  if (!handoffs.delete(tabId)) return false;
  refreshBadge(tabId);
  try {
    await inCardWorld(tabId, cardRemove);
  } catch {}
  return true;
}

// The user clicked Continue in the card, or clicked the toolbar button.
async function continueHandoff(tabId) {
  if (await clearHandoff(tabId)) send({ event: 'handoffDone', tabId });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'buu-continue' && sender.id === chrome.runtime.id && sender.tab?.id !== undefined) {
    void continueHandoff(sender.tab.id);
  }
});

function assertClosable(tabId) {
  if (lent.has(tabId) || claimedBy(tabId)) throw new Error('buu: agents cannot close a lent or claimed tab');
}

// ---------- lite RPC ----------

function assertLiteOwner(session, tabId) {
  if (cdp) throw new Error('buu lite: this browser uses CDP');
  if (typeof session !== 'string' || !Number.isInteger(tabId) || sessionOf(tabId) !== session) {
    throw new Error('buu lite: tab does not belong to this session');
  }
}

function liteTabInfo(tab) {
  return { url: tab.url ?? tab.pendingUrl ?? '', title: tab.title ?? '', status: tab.status };
}

async function liteNavigate({ session, tabId, url, action = 'goto', waitUntil = 'load', timeout = 30000 }) {
  assertLiteOwner(session, tabId);
  if (!['load', 'commit'].includes(waitUntil)) throw new Error('buu lite: navigation waitUntil supports load and commit');
  if (!['goto', 'reload', 'goBack'].includes(action)) throw new Error('buu lite: unknown navigation action');
  const before = await chrome.tabs.get(tabId);
  const target = action === 'goto' ? new URL(url, before.url).href : undefined;
  checkUrl(target);
  if (target && /^javascript:/i.test(target)) throw new Error('buu lite: use evaluate() to run page JavaScript');
  const withoutHash = (href) => href?.split('#')[0];
  const hashChange = target && target !== before.url && withoutHash(target) === withoutHash(before.url);

  return new Promise((resolve, reject) => {
    liteNavigations.get(tabId)?.finish(new Error('buu lite: navigation superseded'));
    let matched = false;
    let finished = false;
    const finish = (error, tab) => {
      finished = true;
      liteNavigations.delete(tabId);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(liteTabInfo(tab));
    };
    const updated = (info, tab) => {
      const href = info.url || tab.url;
      if (info.status === 'loading') {
        matched ||= target ? [href, tab.pendingUrl].includes(target) : true;
        if (matched && waitUntil === 'commit' && href && href !== before.url && href === tab.url) finish(null, tab);
      } else if (info.url && info.url !== before.url && (matched || !target || info.url === target)) {
        matched = true;
        const sameDocument = withoutHash(info.url) === withoutHash(before.url);
        if (waitUntil === 'commit' || (sameDocument && tab.status !== 'loading')) finish(null, tab);
      }
      const newUrl = href && href !== before.url;
      if (!finished && info.status === 'complete' &&
          (matched ? !target || target === before.url || newUrl : target && href === target && newUrl)) {
        finish(null, tab);
      }
    };
    const timer = setTimeout(() => finish(new Error(`buu lite: navigation timed out after ${timeout} ms`)), timeout);
    liteNavigations.set(tabId, { finish, updated });
    void (async () => {
      assertLiteOwner(session, tabId);
      if (action === 'reload') await chrome.tabs.reload(tabId);
      else if (action === 'goBack') {
        if (chrome.tabs.goBack) await chrome.tabs.goBack(tabId);
        else {
          await runLiteScript(tabId, 'MAIN', liteOperation, ['back', {}]);
        }
      } else {
        const tab = await chrome.tabs.update(tabId, { url: target });
        if (!finished && hashChange && tab.url === target && tab.status === 'complete') finish(null, tab);
      }
    })().catch((error) => { if (!finished) finish(error); });
  });
}

async function runLiteScript(tabId, world, func, args) {
  if (world !== 'MAIN' && world !== 'ISOLATED') throw new Error('buu lite: invalid script world');
  const [entry] = await chrome.scripting.executeScript({ target: { tabId }, world, func, args });
  if (entry?.error) throw new Error(String(entry.error?.message ?? entry.error));
  if (!entry?.result) throw new Error('buu lite: script did not return a result from the top frame');
  if (!entry.result.ok) throw new Error(entry.result.error);
  return entry.result;
}

// WebKit serializes func by itself. Everything used by the injected functions lives inside them.
async function liteEvaluate(source, isFunction, hasArg, arg) {
  try {
    const value = await (0, eval)(isFunction ? `(${source})` : source);
    return { ok: true, value: isFunction ? await value(hasArg ? arg : undefined) : value };
  } catch (e) {
    const message = String(e?.message ?? e);
    if (/unsafe-eval|content security policy|code generation.*disallowed/i.test(message)) {
      return { ok: false, error: 'buu lite: page CSP blocked evaluate(); use fixed page or locator operations' };
    }
    return { ok: false, error: message };
  }
}

function liteOperation(op, args) {
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const matches = (actual, expected, exact) => exact ? clean(actual) === clean(expected) : clean(actual).toLowerCase().includes(clean(expected).toLowerCase());
  const text = (el) => clean(el.textContent);
  const labels = (el) => Array.from(el.labels ?? [], text).join(' ');
  const label = (el) => clean(clean(el.getAttribute('aria-labelledby')).split(' ')
    .map((id) => document.getElementById(id)?.textContent).join(' ')) || el.getAttribute('aria-label') || labels(el);
  const name = (el) => label(el) || el.getAttribute('alt') ||
    (el.localName === 'input' && ['button', 'submit', 'reset'].includes(el.type) ? el.value || (el.type === 'submit' ? 'Submit' : '') : '') || text(el);
  const roles = {
    article: 'article', aside: 'complementary', button: 'button', dialog: 'dialog', fieldset: 'group',
    footer: 'contentinfo', header: 'banner', img: 'img', li: 'listitem', main: 'main', nav: 'navigation',
    ol: 'list', option: 'option', p: 'paragraph', progress: 'progressbar', summary: 'button', table: 'table',
    tbody: 'rowgroup', td: 'cell', th: 'columnheader', thead: 'rowgroup', tr: 'row', textarea: 'textbox', ul: 'list',
  };
  const role = (el) => {
    const explicit = clean(el.getAttribute('role')).split(' ')[0];
    if (explicit) return explicit;
    const tag = el.localName;
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'input') {
      return ({
        button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox',
        radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
        text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox',
      })[el.type];
    }
    return roles[tag];
  };
  const visible = (el) => {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.visibility === 'visible' && rect.width > 0 && rect.height > 0;
  };
  const disabled = (el) => el.matches(':disabled') || !!el.closest('[aria-disabled="true"]');
  const find = (root, selector) => {
    let { kind, value, name: expected, exact } = selector;
    if (kind === 'css' && value.startsWith('text=')) {
      kind = 'text';
      value = value.slice(5);
      if (value.startsWith('"') && value.endsWith('"')) { value = JSON.parse(value); exact = true; }
    } else if (kind === 'css' && value.startsWith('role=')) {
      const match = /^role=([\w-]+)(?:\[name=("(?:[^"\\]|\\.)*")\])?$/.exec(value);
      if (!match) throw new Error(`buu lite: invalid role selector ${value}`);
      kind = 'role';
      value = match[1];
      expected = match[2] && JSON.parse(match[2]);
      exact = true;
    }
    if (kind === 'css') return Array.from(root.querySelectorAll(value));
    const elements = Array.from(root.querySelectorAll('*'));
    switch (kind) {
      case 'role':
        return elements.filter((el) => role(el) === value && visible(el) &&
          !el.closest('[aria-hidden="true"]') && (expected === undefined || matches(name(el), expected, exact)));
      case 'text': {
        const hits = elements.filter((el) => !el.closest('script, style, noscript, template') && matches(text(el), value, exact));
        const parents = new Set();
        for (const el of hits) {
          for (let parent = el.parentElement; parent && parent !== root && !parents.has(parent); parent = parent.parentElement) parents.add(parent);
        }
        return hits.filter((el) => !parents.has(el));
      }
      case 'label':
        return elements.filter((el) => {
          const accessibleLabel = label(el);
          return accessibleLabel && matches(accessibleLabel, value, exact);
        });
      case 'placeholder':
        return elements.filter((el) => el.hasAttribute('placeholder') && matches(el.getAttribute('placeholder'), value, exact));
      default: throw new Error(`buu lite: unknown selector kind ${kind}`);
    }
  };
  const signal = (el) => {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const snapshot = (root) => {
    const lines = [];
    function visit(el, depth) {
      if (lines.length >= 100 || depth >= 20 || el.closest('[aria-hidden="true"], script, style, template, noscript')) return;
      const r = role(el);
      const own = clean(Array.from(el.childNodes).filter((node) => node.nodeType === 3).map((node) => node.textContent).join(' '));
      if (visible(el) && (r || own)) {
        const label = (r && !['article', 'main', 'navigation', 'list', 'table', 'rowgroup', 'row'].includes(r) ? name(el) : own).slice(0, 160);
        lines.push(`${'  '.repeat(depth)}- ${r || 'text'}${label ? ' ' + JSON.stringify(label) : ''}`);
        depth++;
        if (['button', 'link', 'heading', 'option'].includes(r)) return;
      }
      for (const child of el.children) visit(child, depth);
    }
    visit(root, 0);
    return lines.join('\n');
  };

  try {
    if (op === 'back') { history.back(); return { ok: true }; }
    if (op === 'content') return { ok: true, value: document.documentElement.outerHTML };
    if (op === 'text') return { ok: true, value: document.body?.innerText ?? '' };
    if (op === 'ready') return { ok: true, value: document.readyState !== 'loading' };

    let selected = [document];
    for (const selector of args.selectors ?? []) {
      selected = [...new Set(selected.flatMap((root) => find(root, selector)))];
      for (const index of selector.indices ?? []) {
        const match = selected.at(index);
        selected = match ? [match] : [];
      }
    }
    const el = args.selectors?.length ? selected[0] : document.body;
    if (op === 'query' && args.field === 'count') return { ok: true, value: selected.length };
    if (op === 'query' && args.field === 'visible') return { ok: true, value: visible(el) };
    if (op === 'waitFor') {
      const states = { attached: !!el, detached: !el, visible: visible(el), hidden: !visible(el) };
      if (!Object.hasOwn(states, args.state)) throw new Error(`buu lite: unsupported selector state ${args.state}`);
      return { ok: true, value: states[args.state] };
    }
    if (!el) return { ok: true, retry: 'element is missing' };
    if (args.strict && selected.length > 1) throw new Error(`buu lite: selector matched ${selected.length} elements; use first(), last() or nth()`);
    if (op === 'query') {
      const fields = {
        textContent: () => el.textContent, innerText: () => el.innerText,
        value: () => {
          if (!['input', 'textarea', 'select'].includes(el.localName)) throw new Error('buu lite: inputValue requires an input, textarea or select');
          return el.value;
        },
        attribute: () => el.getAttribute(args.name),
        boundingBox: () => {
          if (!visible(el)) return null;
          const { x, y, width, height } = el.getBoundingClientRect();
          return { x, y, width, height };
        },
      };
      if (!Object.hasOwn(fields, args.field)) throw new Error(`buu lite: unknown query field ${args.field}`);
      return { ok: true, value: fields[args.field]() };
    }
    if (op === 'snapshot') return { ok: true, value: snapshot(el) };
    if (!visible(el)) return { ok: true, retry: 'element is hidden' };
    if (op !== 'scroll' && disabled(el)) return { ok: true, retry: 'element is disabled' };
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    switch (op) {
      case 'scroll': break;
      case 'click':
        // Native DOM activation sends one untrusted click and runs default actions such as toggling.
        if (typeof el.click === 'function') el.click();
        else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
        break;
      case 'fill': {
        if (el.readOnly) return { ok: true, retry: 'element is read-only' };
        el.focus();
        const proto = el.localName === 'input' ? HTMLInputElement.prototype
          : el.localName === 'textarea' ? HTMLTextAreaElement.prototype : null;
        if (proto && !['button', 'reset', 'submit', 'image', 'file', 'hidden', 'checkbox', 'radio'].includes(el.type)) {
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, args.value);
        } else if (el.isContentEditable) el.textContent = args.value;
        else throw new Error('buu lite: fill requires an editable input, textarea or contenteditable element');
        signal(el);
        break;
      }
      case 'press': {
        el.focus();
        const active = document.activeElement ?? el;
        const keys = args.key === '+' ? ['+'] : args.key.split('+');
        const key = keys.pop();
        const options = { key, bubbles: true, cancelable: true, composed: true, altKey: keys.includes('Alt'),
          ctrlKey: keys.includes('Control'), metaKey: keys.includes('Meta'), shiftKey: keys.includes('Shift') };
        const form = active.form;
        let submitted = false;
        const mark = () => { submitted = true; };
        form?.addEventListener('submit', mark, true);
        try {
          const down = active.dispatchEvent(new KeyboardEvent('keydown', options));
          const typed = down && active.dispatchEvent(new KeyboardEvent('keypress', options));
          const up = active.dispatchEvent(new KeyboardEvent('keyup', options));
          if (typed && up && key === 'Enter' && !keys.length && !submitted &&
              (active.localName === 'input' || active.type === 'submit')) form?.requestSubmit();
        } finally {
          form?.removeEventListener('submit', mark, true);
        }
        break;
      }
      case 'select': {
        if (el.localName !== 'select') throw new Error('buu lite: selectOption requires a select element');
        const options = Array.from(el.options);
        const wanted = args.value === null ? [] : Array.isArray(args.value) ? args.value : [args.value];
        const found = wanted.map((value) => options.find((option, index) => {
          if (disabled(option)) return false;
          if (typeof value === 'string') return option.value === value || option.label === value;
          return (value.value === undefined || option.value === value.value) &&
            (value.label === undefined || option.label === value.label) && (value.index === undefined || index === value.index);
        }));
        if (found.some((option) => !option)) return { ok: true, retry: 'select option is missing or disabled' };
        el.selectedIndex = -1;
        for (const option of el.multiple ? found : found.slice(0, 1)) option.selected = true;
        signal(el);
        return { ok: true, value: Array.from(el.selectedOptions, (option) => option.value) };
      }
      case 'check':
        if (el.localName !== 'input' || !['checkbox', 'radio'].includes(el.type)) throw new Error('buu lite: check requires a checkbox or radio');
        if (!el.checked) el.click();
        if (!el.checked) throw new Error('buu lite: click did not check the element');
        break;
      default: throw new Error(`buu lite: unknown operation ${op}`);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

async function liteScreenshot({ session, tabId }) {
  assertLiteOwner(session, tabId);
  const tabs = chrome.tabs;
  if (typeof tabs.captureVisibleTab !== 'function') throw new Error('buu lite: tabs.captureVisibleTab is unavailable in Search');
  if (!tabs.onActivated) throw new Error('buu lite: Search cannot monitor active tab changes during capture');
  const { windowId } = await tabs.get(tabId);
  const visibleError = 'buu lite: screenshot needs the tab to be visible; use handoff() or claim the visible tab';
  let switched = false;
  const activated = (info) => { if (info.windowId === windowId && info.tabId !== tabId) switched = true; };
  const isActive = async () => (await tabs.query({ windowId, active: true }))[0]?.id === tabId;
  liteCaptureWatchers.add(activated);
  try {
    if (!(await isActive()) || switched) throw new Error(visibleError);
    assertLiteOwner(session, tabId);
    const png = await tabs.captureVisibleTab(windowId, { format: 'png' });
    if (!(await isActive()) || switched) throw new Error(visibleError);
    assertLiteOwner(session, tabId);
    return png;
  } finally {
    liteCaptureWatchers.delete(activated);
  }
}

// ---------- RPC ----------

const rpc = {
  async 'lite.tab'({ session, tabId }) {
    assertLiteOwner(session, tabId);
    const tab = await chrome.tabs.get(tabId);
    assertLiteOwner(session, tabId);
    return liteTabInfo(tab);
  },

  'lite.navigate': liteNavigate,

  async 'lite.exec'({ session, tabId, op, args = {}, world = 'ISOLATED', timeout = 0 }) {
    if (!['query', 'click', 'fill', 'press', 'select', 'check', 'scroll', 'content', 'text', 'ready', 'snapshot', 'waitFor'].includes(op)) {
      throw new Error(`buu lite: unknown operation ${op}`);
    }
    const deadline = Date.now() + timeout;
    for (;;) {
      assertLiteOwner(session, tabId);
      const { value, retry } = await runLiteScript(tabId, world, liteOperation, [op, args]);
      assertLiteOwner(session, tabId);
      if (!retry && (op !== 'waitFor' || value)) return value;
      if (Date.now() >= deadline) {
        throw new Error(`buu lite: ${op} timed out after ${timeout} ms (${retry ?? `expected selector state ${args.state}`})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },

  async 'lite.eval'({ session, tabId, source, isFunction = false, hasArg = false, arg = null }) {
    assertLiteOwner(session, tabId);
    const { value } = await runLiteScript(tabId, 'MAIN', liteEvaluate, [source, isFunction, hasArg, arg]);
    assertLiteOwner(session, tabId);
    return { value };
  },

  'lite.screenshot': liteScreenshot,

  async getInfo() {
    const brands = navigator.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`) ?? [];
    return {
      instanceId,
      extensionVersion: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent,
      cdp,
      brands,
      sessions: Object.fromEntries(
        Object.entries(sessions).map(([n, s]) => [n, { agent: s.agent, claimed: s.claimed }]),
      ),
    };
  },

  async getState() {
    const titles = await groupTitleMap();
    const out = {};
    for (const [name, s] of Object.entries(sessions)) {
      const tabs = [];
      for (const id of s.agent) {
        const d = await tabDetail(id, titles);
        if (d) tabs.push({ ...d, claimed: false, attached: attached.has(id) });
      }
      for (const id of s.claimed) {
        const d = await tabDetail(id, titles);
        if (d) tabs.push({ ...d, claimed: true, attached: attached.has(id) });
      }
      out[name] = { tabs };
    }
    return { sessions: out };
  },

  async listUserTabs() {
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((t) => t.id !== undefined)
      .map((t) => ({
        id: t.id,
        title: t.title ?? '',
        url: t.url ?? t.pendingUrl ?? '',
        windowId: t.windowId,
        groupId: t.groupId ?? -1,
        lastAccessed: t.lastAccessed ?? 0,
        session: sessionOf(t.id) ?? null,
        claimed: Object.values(sessions).some((s) => s.claimed.includes(t.id)),
        lent: lent.has(t.id),
      }));
  },

  async createTab({ session, url }) {
    const sess = ensureSession(session);
    const target = url || 'about:blank';
    checkUrl(target);
    const windowId = await sessionWindowId(sess);
    // The tab joins the session in the same promise. onCreated waits for it (see below).
    const creation = chrome.tabs
      .create({ url: target, active: false, ...(windowId !== undefined ? { windowId } : {}) })
      .then((t) => {
        sess.agent.push(t.id);
        return t;
      });
    creating.add(creation);
    let tab;
    try {
      tab = await creation;
    } finally {
      creating.delete(creation);
    }
    await save();
    try {
      if (cdp) await attach(tab.id);
    } catch (e) {
      sess.agent = sess.agent.filter((i) => i !== tab.id);
      await save();
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw e;
    }
    await addToGroup(session, sess, tab.id, tab.windowId);
    await collapseGroup(sess);
    return { tabId: tab.id, windowId: tab.windowId };
  },

  async claimTab({ session, tabId }) {
    const tab = await chrome.tabs.get(tabId).catch(() => {
      throw new Error(`no tab with id ${tabId}`);
    });
    checkUrl(tab.url ?? tab.pendingUrl);
    const owner = sessionOf(tabId);
    if (owner) throw new Error(`tab ${tabId} already belongs to session "${owner}"`);
    if (cdp) await attach(tabId);
    ensureSession(session).claimed.push(tabId);
    await save();
    refreshBadge(tabId);
    return { tabId, url: tab.url ?? '', title: tab.title ?? '' };
  },

  async attachTab({ tabId }) {
    // A new client (kernel) takes over a tab an old client used. Start from a clean debugger session.
    // Else Runtime.enable sends no execution contexts and page.evaluate hangs.
    const fresh = attached.has(tabId) && used.has(tabId);
    if (fresh) await detach(tabId);
    await attach(tabId);
    return { fresh };
  },

  async handoffBegin({ session, tabId, message }) {
    if (!cdp) assertLiteOwner(session, tabId);
    if (handoffs.has(tabId)) throw new Error(`a handoff already waits in tab ${tabId}`);
    handoffs.set(tabId, { message, session });
    refreshBadge(tabId);
    await revealTab(tabId);
    await showCard(tabId);
    return {};
  },

  async handoffEnd({ tabId }) {
    await clearHandoff(tabId);
    return {};
  },

  async assertClosable({ tabId }) {
    assertClosable(tabId);
    return {};
  },

  async setRunning({ session, running: on }) {
    if (on) running.add(session);
    else running.delete(session);
    for (const id of sessions[session]?.claimed ?? []) refreshBadge(id);
    return {};
  },

  async closeTab({ tabId }) {
    assertClosable(tabId);
    await detach(tabId);
    for (const s of Object.values(sessions)) {
      s.agent = s.agent.filter((i) => i !== tabId);
      s.claimed = s.claimed.filter((i) => i !== tabId);
    }
    await save();
    await chrome.tabs.remove(tabId).catch(() => {});
    return {};
  },

  async detachTab({ tabId }) {
    await detach(tabId);
    for (const s of Object.values(sessions)) {
      s.agent = s.agent.filter((i) => i !== tabId);
      s.claimed = s.claimed.filter((i) => i !== tabId);
    }
    await save();
    refreshBadge(tabId);
    return {};
  },

  async cdp({ tabId, sessionId, method, params }) {
    if (!cdp) throw new Error('buu lite: CDP is unavailable in Search');
    if (!attached.has(tabId)) await attach(tabId); // re-attach after the user clicked Cancel
    if (method !== 'Target.getTargetInfo') used.add(tabId);
    const target = sessionId ? { tabId, sessionId } : { tabId };
    return await chrome.debugger.sendCommand(target, method, params);
  },

  // Test-only. The host exposes these only when BUU_TEST=1.
  async 'test.toolbarClick'({ tabId }) {
    await onToolbarClick({ id: tabId });
    return {};
  },

  async 'test.card'({ tabId }) {
    return await inCardWorld(tabId, cardInfo);
  },

  // A real mouse click on the Continue button. It goes through Chrome input, as a user click does.
  async 'test.cardClick'({ tabId }) {
    if (!cdp) throw new Error('buu lite: use the real Continue or toolbar button');
    const info = await inCardWorld(tabId, cardInfo);
    if (!info) throw new Error('no card in this tab');
    const x = info.rect.x + info.rect.width / 2;
    const y = info.rect.y + info.rect.height / 2;
    for (const [type, extra] of [['mouseMoved', {}], ['mousePressed', { button: 'left', clickCount: 1 }], ['mouseReleased', { button: 'left', clickCount: 1 }]]) {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
    }
    return {};
  },

  async 'test.navigate'({ tabId, url }) {
    await chrome.tabs.update(tabId, { url });
    return {};
  },

  async 'test.badge'({ tabId }) {
    return { text: await chrome.action.getBadgeText({ tabId }) };
  },

  async 'test.tabs'() {
    const tabs = await chrome.tabs.query({});
    const groups = cdp || await canGroup() ? await chrome.tabGroups.query({}).catch(() => []) : [];
    return {
      tabs: tabs.map((t) => ({ id: t.id, active: t.active, windowId: t.windowId, groupId: t.groupId, url: t.url ?? '' })),
      groups: groups.map((g) => ({ id: g.id, title: g.title, collapsed: g.collapsed })),
    };
  },

  async endSession({ session, keep = [] }) {
    const sess = sessions[session];
    const result = { closed: [], detached: [], kept: [] };
    if (!sess) return result;
    for (const id of sess.agent) {
      if (keep.includes(id)) {
        await detach(id);
        if (cdp || await canGroup()) await chrome.tabs.ungroup(id).catch(() => {});
        result.kept.push(id);
      } else {
        await detach(id);
        await chrome.tabs.remove(id).catch(() => {});
        result.closed.push(id);
      }
    }
    for (const id of sess.claimed) {
      await detach(id);
      result.detached.push(id);
    }
    delete sessions[session];
    running.delete(session);
    await save();
    for (const id of result.detached) refreshBadge(id);
    return result;
  },
};

// ---------- events to the host ----------

// Page.windowOpen names the real opener. tab.openerTabId can be wrong (headless reports the active tab).
const recentOpens = []; // { session, at, url }
const creating = new Set(); // tabs.create calls in flight. Their onCreated can arrive before the tab id is known.

if (cdp) chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !sessionOf(source.tabId)) return;
  if (method === 'Page.windowOpen' && !source.sessionId) {
    recentOpens.push({ session: sessionOf(source.tabId), at: Date.now(), url: params?.url });
  }
  send({ event: 'cdp', tabId: source.tabId, sessionId: source.sessionId, method, params });
});

if (cdp) chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  used.delete(source.tabId);
  if (sessionOf(source.tabId)) send({ event: 'detached', tabId: source.tabId, reason });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!cdp) liteNavigations.get(tabId)?.finish(new Error('buu lite: tab closed during navigation'));
  attached.delete(tabId);
  used.delete(tabId);
  if (lent.delete(tabId)) await saveLent();
  if (handoffs.delete(tabId)) send({ event: 'handoffAborted', tabId, reason: 'the tab was closed' });
  const name = sessionOf(tabId);
  if (!name) return;
  const s = sessions[name];
  s.agent = s.agent.filter((i) => i !== tabId);
  s.claimed = s.claimed.filter((i) => i !== tabId);
  await save();
  send({ event: 'tabRemoved', tabId, session: name });
});

// Popups opened by a session tab join the session.
chrome.tabs.onCreated.addListener(async (tab) => {
  await ready;
  // Our own tabs.create calls started before this event. Wait until they put their tab in a session.
  // The tab URL is empty for a popup here, so matching by URL does not work.
  await Promise.allSettled([...creating]);
  if (tab.id === undefined || sessionOf(tab.id)) return;
  const freshOpen = () => {
    while (recentOpens.length && Date.now() - recentOpens[0].at > 3000) recentOpens.shift();
    return recentOpens.shift();
  };
  let open = cdp ? freshOpen() : undefined;
  // Page.windowOpen can arrive after onCreated. Wait a short time when the tab has an opener.
  for (let i = 0; cdp && !open && tab.openerTabId !== undefined && i < 10; i++) {
    await new Promise((r) => setTimeout(r, 50));
    open = freshOpen();
  }
  if (sessionOf(tab.id)) return;
  const hasOpener = cdp ? tab.openerTabId !== undefined : Number.isInteger(tab.openerTabId) && tab.openerTabId !== tab.id;
  const name = open?.session ?? (hasOpener ? sessionOf(tab.openerTabId) : undefined);
  log(`onCreated tab ${tab.id} opener=${tab.openerTabId} windowOpen=${open?.session} -> session ${name}`);
  if (!name) return;
  const sess = sessions[name];
  try {
    checkUrl(tab.url ?? tab.pendingUrl);
    sess.agent.push(tab.id);
    await save();
    if (cdp) await attach(tab.id);
    await addToGroup(name, sess, tab.id, tab.windowId);
    await collapseGroup(sess);
    send({ event: 'tabCreated', session: name, tabId: tab.id });
  } catch (e) {
    log('popup attach failed', e);
  }
});

setState('connecting');
connect();
