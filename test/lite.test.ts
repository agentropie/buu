import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import { supportsCdp } from '../host/capabilities.ts';
import type { ExtensionChannel } from '../host/ext.ts';
import { Hub } from '../host/hub.ts';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

class BrowserEvent<Args extends unknown[]> {
  listeners = new Set<(...args: Args) => unknown>();
  addListener = (fn: (...args: Args) => unknown) => this.listeners.add(fn);
  removeListener = (fn: (...args: Args) => unknown) => this.listeners.delete(fn);

  async emit(...args: Args) {
    await Promise.all([...this.listeners].map((fn) => fn(...args)));
  }
}

type Tab = { id: number; windowId: number; active: boolean; url: string; title: string; status: string; pendingUrl?: string; openerTabId?: number };
type Injection = { target: { tabId: number }; world: string; func: (...args: any[]) => unknown; args: unknown[] };

function fakeSearch(beforeScript?: (injection: Injection) => void | Promise<void>) {
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const area = (data: Record<string, unknown>) => ({
    get: async (key: string) => key in data ? plain({ [key]: data[key] }) : {},
    set: async (value: object) => { Object.assign(data, plain(value)); },
  });
  const fixtures = new Map<number, Tab>();
  const frames = new Map<string, ReturnType<typeof createContext>>();
  const injections: Injection[] = [];
  const badges = new Map<number | undefined, string>();
  let messages: BrowserEvent<[any]>;
  const replies: BrowserEvent<[any]> = new BrowserEvent();
  let nextRequest = 0;
  let nextTab = 1;
  const action = {
    onClicked: new BrowserEvent<[Tab]>(),
    setBadgeText: async ({ tabId, text }: { tabId?: number; text: string | null }) => {
      if (text === null) badges.delete(tabId);
      else badges.set(tabId, text);
    },
    setBadgeBackgroundColor: async () => {},
    setTitle: async () => {},
    getBadgeText: async ({ tabId }: { tabId: number }) => badges.get(tabId) ?? badges.get(undefined),
  };
  function add(url: string, active = false, windowId = 1): Tab {
    const tab = { id: nextTab++, windowId, active, url, title: url, status: 'complete' };
    fixtures.set(tab.id, tab);
    return tab;
  }
  const tabs = {
    get: async (id: number) => {
      const t = fixtures.get(id);
      if (!t) throw new Error('missing tab');
      return { ...t };
    },
    query: async ({ active, windowId }: { active?: boolean; windowId?: number }) =>
      [...fixtures.values()].filter((t) => (active === undefined || active === t.active) && (windowId === undefined || windowId === t.windowId)),
    onCreated: new BrowserEvent<[Tab]>(),
    onRemoved: new BrowserEvent<[number, { windowId: number; isWindowClosing: boolean }]>(),
    onUpdated: new BrowserEvent<[number, { url?: string; status?: string }, Tab]>(),
    onActivated: new BrowserEvent<[{ windowId: number; tabId: number }]>(),
    create: async ({ url, active, windowId }: { url: string; active: boolean; windowId: number }) => {
      const tab = add(url, active, windowId);
      void tabs.onCreated.emit(tab);
      return tab;
    },
    remove: async (id: number) => {
      const { windowId } = fixtures.get(id)!;
      fixtures.delete(id);
      await tabs.onRemoved.emit(id, { windowId, isWindowClosing: false });
    },
    update: async (id: number, patch: { url?: string; active?: boolean }) => {
      const tab = fixtures.get(id)!;
      if (patch.active) {
        for (const t of fixtures.values()) if (t.windowId === tab.windowId) t.active = t.id === id;
        await tabs.onActivated.emit({ windowId: tab.windowId, tabId: id });
      }
      if (patch.url) {
        tab.url = patch.url;
        tab.title = 'Example Domain';
        tab.status = 'complete';
        void tabs.onUpdated.emit(id, { status: 'complete', url: tab.url }, { ...tab });
      }
      return tab;
    },
    captureVisibleTab: undefined as undefined | ((windowId: number, options: { format: string }) => Promise<string>),
  };

  function start() {
    for (const event of [action.onClicked, tabs.onCreated, tabs.onRemoved, tabs.onUpdated, tabs.onActivated]) {
      event.listeners.clear();
    }
    messages = new BrowserEvent();
    const chrome = {
      get debugger(): never { throw new Error('unexpected debugger access'); },
      get tabGroups(): never { throw new Error('unexpected tab group access'); },
      storage: { local: area(local), session: area(session) },
      permissions: { contains: async () => false },
      action,
      runtime: {
        connectNative: () => ({ onMessage: messages, onDisconnect: new BrowserEvent(), postMessage: (msg: unknown) => void replies.emit(msg) }),
        onStartup: new BrowserEvent(), onInstalled: new BrowserEvent(), onMessage: new BrowserEvent(),
        getManifest: () => ({ version: 'test' }),
      },
      alarms: { create() {}, onAlarm: new BrowserEvent() },
      tabs,
      windows: { getLastFocused: async () => ({ id: 1 }) },
      scripting: {
        async executeScript(injection: Injection) {
          injections.push(injection);
          await beforeScript?.(injection);
          const { args, func, target, world } = injection;
          const frame = frames.get(`${target.tabId}:${world}`);
          if (!frame) {
            assert.match(func.name, /^card/);
            return [{ result: null }];
          }
          // Recreate the injected function in a separate world with no worker closures.
          return [{ result: await runInContext(`(${func.toString()})(...${JSON.stringify(args)})`, frame) }];
        },
      },
    };
    runInContext(source, createContext({ chrome, __searchShim: true, AbortController, crypto, navigator, URL, setTimeout, clearTimeout, console: { log() {} } }));
  }

  function call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++nextRequest;
    return new Promise((resolve, reject) => {
      const done = (msg: any) => {
        if (msg.id !== id) return;
        replies.removeListener(done);
        if ('error' in msg) reject(new Error(msg.error));
        else resolve(plain(msg.result));
      };
      replies.addListener(done);
      void messages.emit({ id, method, params });
    });
  }

  return { start, call, add, tabs, frames, fixtures, injections, badges, action, replies };
}

function connect(search: ReturnType<typeof fakeSearch>) {
  class Bridge extends EventEmitter {
    call = search.call;
  }
  const bridge = new Bridge();
  search.replies.addListener((msg) => { if (msg.event) bridge.emit('event', msg); });
  const hub = new Hub(bridge as unknown as ExtensionChannel, () => {});
  hub.browser = 'search';
  return hub;
}

function fixture() {
  class Element extends EventTarget {
    parentElement?: Element;
    children: Element[] = [];
    childNodes: { nodeType: number; textContent: string }[] = [];
    labels: Element[] = [];
    type = '';
    value = '';
    checked = false;
    hidden = false;
    disabled = false;
    form?: EventTarget & { requestSubmit: (submitter?: Element) => void };
    localName: string;
    attrs: Record<string, string>;
    constructor(localName: string, attrs: Record<string, string> = {}, label = '') {
      super();
      this.localName = localName;
      this.attrs = attrs;
      if (label) this.childNodes.push({ nodeType: 3, textContent: label });
    }
    get textContent(): string { return [...this.childNodes, ...this.children].map((item) => item.textContent).join(''); }
    get innerText(): string { return this.textContent; }
    append(...elements: Element[]) {
      for (const el of elements) {
        el.parentElement = this;
        this.children.push(el);
      }
    }
    getAttribute(attr: string) { return this.attrs[attr] ?? null; }
    hasAttribute(attr: string) { return attr in this.attrs; }
    matches(selector: string) {
      return selector === '*' || selector === this.localName || selector === `#${this.attrs.id}` || (selector === ':disabled' && this.disabled);
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    closest(selector: string): Element | undefined {
      return selector.split(', ').some((part) => this.matches(part)) ? this : this.parentElement?.closest(selector);
    }
    getBoundingClientRect() { return { x: 1, y: 2, width: this.hidden ? 0 : 20, height: 10 }; }
    scrollIntoView() {}
    focus() { if (['button', 'input', 'a'].includes(this.localName)) document.activeElement = this; }
    click() {
      if (this.type === 'checkbox') this.checked = !this.checked;
      this.dispatchEvent(new Event('click'));
    }
  }

  class Input extends Element {
    constructor(attrs: Record<string, string>, type = 'text') {
      super('input', attrs);
      this.type = type;
    }
  }
  Object.defineProperty(Input.prototype, 'value', {
    set(this: Element, value: string) { Object.defineProperty(this, 'value', { value, writable: true, configurable: true }); },
  });
  const body = new Element('body');
  const main = new Element('main');
  const heading = new Element('h1', {}, 'Orders');
  const button = new Element('button', { 'aria-label': 'Save order' });
  button.append(new Element('span', {}, 'Save'));
  const button2 = new Element('button', {}, 'Cancel');
  const input = new Input({ id: 'name', placeholder: 'Full name' });
  input.labels = [new Element('label', {}, 'Customer name')];
  const checkbox = new Input({ id: 'checked' }, 'checkbox');
  const html = new Element('html');
  html.append(body);
  body.append(main);
  main.append(heading, button, button2, input, checkbox);
  const document = {
    activeElement: body,
    body,
    documentElement: html,
    readyState: 'complete',
    getElementById: (id: string) => html.querySelectorAll(`#${id}`)[0],
    querySelectorAll: (selector: string) => [...(html.matches(selector) ? [html] : []), ...html.querySelectorAll(selector)],
  };
  class KeyboardEvent extends Event {}
  const globals = { document, location: { href: 'https://example.test/' }, Event, KeyboardEvent,
    HTMLInputElement: Input, getComputedStyle: () => ({ visibility: 'visible' }) };
  return { globals, main, button, input, checkbox, Element };
}

test('the CDP field is opt-out for legacy handshakes and registry entries', () => {
  assert.equal(supportsCdp({}), true);
  assert.equal(supportsCdp({ cdp: true }), true);
  assert.equal(supportsCdp({ cdp: false }), false);
});

test('lite kernel, Hub and Search worker map selectors and operations without CDP', async (t) => {
  const search = fakeSearch();
  search.start();
  const hub = connect(search);
  hub.cdp = supportsCdp(await search.call('getInfo'));
  assert.equal(hub.cdp, false);
  t.after(() => hub.shutdown());

  const js = (code: string, session = 'test') => hub.runJs(session, code, 4000);
  const firstResult = await js(`await page.goto('https://example.test/'); return [page.url(), await page.title(), context, browser]`);
  assert.equal(firstResult.ok, true, firstResult.error ?? '');
  assert.deepEqual(JSON.parse(firstResult.output!), ['https://example.test/', 'Example Domain', null, null]);
  const first = [...search.fixtures.values()][0];
  const claimed = search.add(first.url, true);
  const fixtureDom = fixture();
  const isolated = createContext(fixtureDom.globals);
  const main = createContext({ ...fixtureDom.globals, fixtureIdentity: 'page main' });
  search.frames.set(`${claimed.id}:ISOLATED`, isolated);
  search.frames.set(`${claimed.id}:MAIN`, main);
  const signals: string[] = [];
  for (const event of ['input', 'change']) fixtureDom.input.addEventListener(event, () => signals.push(event));
  fixtureDom.button.addEventListener('click', () => signals.push('click'));

  await hub.claim('test', claimed.id, 4000); // Same URL as the first tab.
  const result = await js(`
    await page.locator('role=button[name="Save order"]').click();
    await page.getByLabel('Customer name').fill('Ada');
    await page.check('#checked');
    await page.waitForSelector('text="Orders"', { timeout: 500 });
    return {
      tabId: page.tabId, labels: await page.getByPlaceholder('Full name').inputValue(),
      first: await page.locator('main').locator('button').first().getAttribute('aria-label'),
      last: await (await page.locator('button').all()).at(-1).innerText(),
      visible: await page.getByRole('button', { name: 'Cancel' }).isVisible(),
      snapshot: await page.locator('body').ariaSnapshot(),
      main: await page.evaluate((arg) => globalThis.fixtureIdentity + arg, '!'),
      missingArg: await page.evaluate((arg) => typeof arg),
    };
  `);
  assert.equal(result.ok, true, result.error ?? '');
  assert.deepEqual(JSON.parse(result.output!), {
    tabId: claimed.id, labels: 'Ada', first: 'Save order', last: 'Cancel', visible: true,
    snapshot: '- main\n  - heading "Orders"\n  - button "Save order"\n  - button "Cancel"\n  - textbox "Customer name"\n  - checkbox',
    main: 'page main!', missingArg: 'undefined',
  });
  assert.deepEqual(signals, ['click', 'input', 'change']);
  assert.equal(fixtureDom.checkbox.checked, true);
  assert.ok(search.injections.some((call) => call.world === 'MAIN' && call.func.name === 'liteEvaluate'));
  assert.match((await js('await page.route("**", () => {})')).error!, /route is not supported in search; supported:/);
  assert.match((await js('await page.click("#missing", { timeout: 25 })')).error!, /click timed out after 25 ms/);

  search.frames.set(`${claimed.id}:MAIN`, createContext({}, { codeGeneration: { strings: false } }));
  assert.match((await js('return await page.evaluate(() => 42)')).error!, /page CSP blocked evaluate\(\); use fixed/);

  const other = search.add(claimed.url);
  await hub.claim('other', other.id, 4000);
  assert.match((await js(`Object.defineProperty(page, "tabId", { value: ${other.id} }); await page.title()`)).error!, /tab does not belong/);
  const ended = await hub.end('test', []);
  assert.deepEqual(ended, { closed: [first.id], detached: [claimed.id], kept: [] });
  assert.ok(search.fixtures.has(claimed.id));
});

test('lite navigation ignores other tabs and cleans up after completion, failure, close and timeout', async () => {
  const search = fakeSearch();
  search.start();
  const tab = search.add('https://old.test/');
  await search.call('claimTab', { session: 's', tabId: tab.id });
  const target = 'https://wanted.test/';
  const redirect = 'https://redirect.test/';
  const params = { session: 's', tabId: tab.id, url: target, timeout: 300 };
  const baseline = search.tabs.onUpdated.listeners.size;
  search.tabs.update = async () => {
    assert.equal(search.tabs.onUpdated.listeners.size, baseline);
    await search.tabs.onUpdated.emit(999, { status: 'complete', url: target }, { ...tab, url: target });
    const unrelated = 'https://unrelated.test/';
    await search.tabs.onUpdated.emit(tab.id, { status: 'loading' }, { ...tab, pendingUrl: unrelated });
    await search.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab, url: unrelated });
    await search.tabs.onUpdated.emit(tab.id, { status: 'loading' }, { ...tab, status: 'loading' });
    await search.tabs.onUpdated.emit(tab.id, { status: 'complete' }, tab);
    await search.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab, url: redirect });
    return tab;
  };
  assert.equal((await search.call('lite.navigate', params)).url, redirect);
  assert.equal(search.tabs.onUpdated.listeners.size, baseline);

  search.tabs.update = async () => {
    await search.tabs.onUpdated.emit(tab.id, { status: 'loading', url: target }, { ...tab, url: target, status: 'loading' });
    await search.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab, url: target });
    throw new Error('update failed');
  };
  for (const waitUntil of ['load', 'commit']) {
    await assert.rejects(search.call('lite.navigate', { ...params, waitUntil }), /update failed/);
  }
  assert.equal(search.tabs.onUpdated.listeners.size, baseline);
  search.tabs.update = () => new Promise(() => {});
  await assert.rejects(search.call('lite.navigate', { ...params, timeout: 15 }), /navigation timed out/);
  assert.equal(search.tabs.onUpdated.listeners.size, baseline);
  search.tabs.update = async () => { await search.tabs.remove(tab.id); return tab; };
  await assert.rejects(search.call('lite.navigate', params), /tab closed/);
  assert.equal(search.tabs.onUpdated.listeners.size, baseline);
});

test('lite locator polling stops on the call deadline or cancellation with the tab still owned', { timeout: 5000 }, async (t) => {
  let firstPoll = Promise.withResolvers<void>();
  const search = fakeSearch(({ args }) => { if (args[0] === 'fill') firstPoll.resolve(); });
  search.start();
  const hub = connect(search);
  hub.cdp = false;
  t.after(() => hub.shutdown());
  const tab = search.add('https://example.test/');
  const dom = fixture();
  search.frames.set(`${tab.id}:ISOLATED`, createContext(dom.globals));
  await hub.claim('s', tab.id, 4000);

  const fill = 'await page.fill("#name", "unexpected", { timeout: 5000 })';
  for (const stop of ['timeout', 'abort']) {
    dom.main.children = dom.main.children.filter((el) => el !== dom.input);
    firstPoll = Promise.withResolvers<void>();
    const abort = new AbortController();
    const running = hub.runJs('s', fill, stop === 'timeout' ? 350 : 4000, undefined, abort.signal);
    const stopped = assert.rejects(running, stop === 'timeout' ? /kernel was dropped/ : /kernel exited/);
    await firstPoll.promise;
    if (stop === 'abort') abort.abort();
    await stopped;
    const polls = search.injections.filter(({ args }) => args[0] === 'fill');
    assert.equal(typeof polls.at(-1)?.args[2], 'number');
    dom.main.append(dom.input);
    const restarted = await hub.runJs('s', 'await page.waitForTimeout(150); return await page.inputValue("#name")', 4000);
    assert.equal(restarted.output, '""', restarted.error ?? '');
    assert.equal(search.injections.filter(({ args }) => args[0] === 'fill').length, polls.length);
    assert.equal(hub.tabToSession.get(tab.id), 's');
  }
});

test('lite checks an expired call before polling and before a queued script can act', { timeout: 5000 }, async () => {
  const queued = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const search = fakeSearch(async ({ args }) => {
    if (args[0] !== 'click') return;
    entered.resolve();
    await queued.promise;
  });
  search.start();
  const tab = search.add('https://example.test/');
  const dom = fixture();
  search.frames.set(`${tab.id}:ISOLATED`, createContext(dom.globals));
  await search.call('claimTab', { session: 's', tabId: tab.id });
  const params = { session: 's', tabId: tab.id, kernelId: 'kernel', callId: 1, op: 'click',
    args: { selectors: [{ kind: 'css', value: 'button', indices: [0] }] } };
  await assert.rejects(search.call('lite.exec', { ...params, deadline: Date.now() - 1 }), /deadline exceeded/);
  assert.equal(search.injections.length, 0);

  let clicked = false;
  dom.button.addEventListener('click', () => { clicked = true; });
  const deadline = Date.now() + 200;
  const late = assert.rejects(search.call('lite.exec', { ...params, deadline }), /deadline exceeded/);
  await entered.promise;
  await new Promise((resolve) => setTimeout(resolve, deadline - Date.now() + 10));
  queued.resolve();
  await late;
  assert.equal(clicked, false);
});

test('lite Enter requires focus and preserves the submit button', async () => {
  const search = fakeSearch();
  search.start();
  const tab = search.add('https://example.test/');
  const dom = fixture();
  const submissions: (InstanceType<typeof dom.Element> | undefined)[] = [];
  const form = Object.assign(new EventTarget(), {
    requestSubmit(submitter?: InstanceType<typeof dom.Element>) { submissions.push(submitter); },
  });
  dom.input.form = form;
  dom.button.form = form;
  dom.button.type = 'submit';
  dom.input.focus();
  let inputKeys = 0;
  dom.input.addEventListener('keydown', () => { inputKeys++; });
  search.frames.set(`${tab.id}:ISOLATED`, createContext(dom.globals));
  await search.call('claimTab', { session: 's', tabId: tab.id });
  const press = (value: string) => search.call('lite.exec', { session: 's', tabId: tab.id, op: 'press',
    args: { key: 'Enter', selectors: [{ kind: 'css', value }] } });
  await assert.rejects(press('h1'), /could not focus the target/);
  assert.equal(inputKeys, 0);
  assert.deepEqual(submissions, []);
  await press('button');
  await press('#name');
  assert.deepEqual(submissions, [dom.button, undefined]);
});

test('lite page.url follows a link after waitForSelector and receives committed tab events', async (t) => {
  const search = fakeSearch();
  search.start();
  const hub = connect(search);
  hub.cdp = false;
  t.after(() => hub.shutdown());
  const tab = search.add('https://example.test/');
  const dom = fixture();
  const link = new dom.Element('a', { id: 'link' }, 'Open');
  dom.main.append(link);
  link.addEventListener('click', () => {
    tab.url = dom.globals.location.href = 'https://example.test/destination';
    dom.main.append(new dom.Element('div', { id: 'destination' }));
  });
  const pageDriven = new dom.Element('button', { id: 'page-driven' });
  dom.main.append(pageDriven);
  pageDriven.addEventListener('click', () => {
    tab.url = dom.globals.location.href = 'https://example.test/next';
    void search.tabs.onUpdated.emit(tab.id, { url: tab.url }, { ...tab });
  });
  search.frames.set(`${tab.id}:ISOLATED`, createContext(dom.globals));
  await hub.claim('s', tab.id, 4000);
  const result = await hub.runJs('s', `
    await page.click('#link');
    await page.waitForSelector('#destination');
    const linked = page.url();
    await page.click('#page-driven');
    return [linked, page.url()];
  `, 4000);
  assert.equal(result.ok, true, result.error ?? '');
  assert.deepEqual(JSON.parse(result.output!), ['https://example.test/destination', 'https://example.test/next']);
});

test('lite screenshots require native capture and an unchanged active tab in its own window', async () => {
  const search = fakeSearch();
  search.start();
  const tab = search.add('https://example.test/', false, 2);
  const other = search.add('https://example.test/other', true, 2);
  await search.call('claimTab', { session: 's', tabId: tab.id });
  const params = { session: 's', tabId: tab.id };
  await assert.rejects(search.call('lite.screenshot', params), /captureVisibleTab is unavailable/);
  let captures = 0;
  search.tabs.captureVisibleTab = async (windowId, options) => {
    captures++;
    assert.equal(windowId, 2);
    assert.deepEqual(plain(options), { format: 'png' });
    return 'data:image/png;base64,iVBORw0KGgo=';
  };
  await assert.rejects(search.call('lite.screenshot', params), /needs the tab to be visible/);
  assert.equal(captures, 0);
  assert.equal(tab.active, false);
  await search.tabs.update(tab.id, { active: true });
  assert.match(await search.call('lite.screenshot', params), /^data:image\/png/);

  const capture = search.tabs.captureVisibleTab;
  const unrelated = search.add('https://unrelated.test/', false, 3);
  search.tabs.captureVisibleTab = async (...args) => {
    await search.tabs.update(unrelated.id, { active: true });
    return capture(...args);
  };
  assert.match(await search.call('lite.screenshot', params), /^data:image\/png/);
  search.tabs.captureVisibleTab = async (...args) => {
    // Both queries see A. Search delivers the A → B → A callbacks after native capture returns.
    tab.active = false;
    other.active = true;
    const png = await capture(...args);
    tab.active = true;
    other.active = false;
    setTimeout(() => {
      void search.tabs.onActivated.emit({ windowId: 2, tabId: other.id });
      void search.tabs.onActivated.emit({ windowId: 2, tabId: tab.id });
    }, 40);
    return png;
  };
  await assert.rejects(search.call('lite.screenshot', params), /needs the tab to be visible/);
  search.tabs.captureVisibleTab = async (...args) => {
    const png = await capture(...args);
    // A queued removal can be observed while the active-tab snapshot is still stale.
    setTimeout(() => void search.tabs.onRemoved.emit(tab.id, { windowId: 2, isWindowClosing: false }), 40);
    return png;
  };
  await assert.rejects(search.call('lite.screenshot', params), /needs the tab to be visible/);
  assert.equal(search.tabs.onActivated.listeners.size, 1);
  assert.equal(search.tabs.onRemoved.listeners.size, 1);
});

test('lite lending, badge transitions, handoff and worker restart preserve the right tabs', { timeout: 5000 }, async (t) => {
  const search = fakeSearch();
  search.start();
  const first = search.add('https://first.test/', true);
  const second = search.add('https://second.test/');
  await search.call('test.toolbarClick', { tabId: first.id });
  assert.equal(search.badges.get(first.id), 'ON');
  assert.equal(search.badges.has(second.id), false);
  assert.equal((await search.call('listUserTabs')).find((tab: { id: number }) => tab.id === first.id).lent, true);

  const hub = connect(search);
  hub.cdp = false;
  t.after(() => hub.shutdown());
  await hub.claim('s', first.id, 4000);
  const pause = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (search.badges.get(first.id) === 'RUN') return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('RUN badge never appeared');
  };
  const running = hub.runJs('s', 'await page.waitForTimeout(200)', 4000);
  await pause();
  assert.equal(search.badges.has(second.id), false);
  assert.equal((await running).ok, true);
  assert.equal(search.badges.get(first.id), 'ON');
  const handoff = Promise.withResolvers<void>();
  const waiting = hub.runJs('s', 'await handoff("Review this tab"); return page.url()', 4000, (event) => {
    if (event.event === 'handoff') handoff.resolve();
  });
  await handoff.promise;
  assert.equal(search.badges.get(first.id), 'WAIT');
  assert.equal(search.badges.has(second.id), false);
  await search.action.onClicked.emit(first);
  assert.equal((await waiting).output, '"https://first.test/"');
  assert.equal(search.badges.get(first.id), 'ON');

  const popup = { ...search.add('https://popup.test/'), openerTabId: first.id };
  const unrelated = search.add('https://unrelated.test/');
  await search.tabs.onCreated.emit(popup);
  await search.tabs.onCreated.emit(unrelated);
  assert.equal(hub.tabToSession.get(popup.id), 's');
  assert.equal(hub.tabToSession.has(unrelated.id), false);

  await search.call('test.toolbarClick', { tabId: second.id });
  search.badges.clear();
  search.start();
  const restored = await search.call('getInfo');
  assert.deepEqual(restored.sessions, { s: { agent: [popup.id], claimed: [first.id] } });
  assert.equal((await search.call('listUserTabs')).find((tab: { id: number }) => tab.id === second.id).lent, true);
  assert.equal(search.badges.get(first.id), 'ON');
  assert.equal(search.badges.get(second.id), 'ON');

  const cancelled = hub.runJs('s', 'await page.waitForTimeout(3000)', 4000);
  const tookBack = assert.rejects(cancelled, /the user took tab .* back. The running call stopped/);
  await pause();
  await search.call('test.toolbarClick', { tabId: first.id });
  await tookBack;
  assert.equal(search.badges.has(first.id), false);
  assert.equal(search.badges.get(second.id), 'ON');
  assert.ok(search.fixtures.has(first.id));
});
