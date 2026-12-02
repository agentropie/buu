import { writeFile } from 'node:fs/promises';

export type LiteCall = (op: string, payload: Record<string, unknown>) => Promise<any>;
export const updateLiteUrl = Symbol('updateLiteUrl');
type TabInfo = { url: string; title: string; status?: string };
type Selector = { kind: 'css' | 'role' | 'text' | 'label' | 'placeholder'; value: string; name?: string; exact?: boolean; indices?: number[] };
type Timeout = { timeout?: number };
type SelectorState = 'attached' | 'detached' | 'visible' | 'hidden';
type WaitOptions = Timeout & { state?: SelectorState };
type NavigationOptions = Timeout & { waitUntil?: 'load' | 'commit' };
type NameOptions = { exact?: boolean };
type SelectOption = string | { value?: string; label?: string; index?: number };
type LocatorExec = (op: string, args: Record<string, unknown>, timeout: number) => Promise<any>;
const DEFAULT_TIMEOUT = 5000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function timeoutOf(options: Timeout): number {
  const ms = options.timeout ?? DEFAULT_TIMEOUT;
  if (!Number.isFinite(ms) || ms < 0 || ms > 2 ** 31 - 1) throw new Error('buu lite: invalid timeout');
  return ms;
}

export class LitePage {
  readonly tabId: number;
  #rpc: LiteCall;
  #browser: string;
  #url: string;

  constructor(tabId: number, url: string, browser: string, rpc: LiteCall) {
    this.tabId = tabId;
    this.#url = url;
    this.#browser = browser;
    this.#rpc = rpc;
    return new Proxy(this, {
      get(target, key) {
        if (key === 'then') return undefined;
        if (typeof key === 'string' && !(key in target)) {
          const methods = Object.getOwnPropertyNames(LitePage.prototype).filter((name) => name !== 'constructor').join(', ');
          throw new Error(`buu lite: ${key} is not supported in ${target.#browser}; supported: ${methods}`);
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' && key !== 'constructor' ? value.bind(target) : value;
      },
    });
  }

  #call(method: string, args: Record<string, unknown> = {}) {
    return this.#rpc(method, { ...args, tabId: this.tabId });
  }

  async #info(): Promise<TabInfo> {
    const tab: TabInfo = await this.#call('lite.tab');
    this.#url = tab.url;
    return tab;
  }

  async #navigate(action: string, options: NavigationOptions, url?: string): Promise<null> {
    const tab: TabInfo = await this.#call('lite.navigate', { action, url, waitUntil: options.waitUntil, timeout: timeoutOf(options) });
    this.#url = tab.url;
    return null; // Lite has no network response object.
  }

  async #exec(op: string, args?: Record<string, unknown>, timeout?: number) {
    const result = await this.#call('lite.exec', { op, args, timeout });
    if (op === 'waitFor') this.#url = result.url;
    return result;
  }

  [updateLiteUrl](url: string) { this.#url = url; }

  goto(url: string, options: NavigationOptions = {}) { return this.#navigate('goto', options, url); }
  reload(options: NavigationOptions = {}) { return this.#navigate('reload', options); }
  goBack(options: NavigationOptions = {}) { return this.#navigate('goBack', options); }
  url() { return this.#url; }
  async title() { return (await this.#info()).title; }
  content() { return this.#exec('content'); }

  async evaluate(fnOrString: string | ((arg: any) => unknown), arg?: unknown) {
    const isFunction = typeof fnOrString === 'function';
    const { value } = await this.#call('lite.eval', { source: String(fnOrString), isFunction, hasArg: arg !== undefined, arg });
    return value;
  }

  async screenshot({ path, ...options }: { path?: string } = {}) {
    if (Object.keys(options).length) throw new Error('buu lite: screenshot supports only the path option');
    const data: string = await this.#call('lite.screenshot');
    const prefix = 'data:image/png;base64,';
    if (typeof data !== 'string' || !data.startsWith(prefix)) throw new Error('buu lite: captureVisibleTab did not return a PNG');
    const png = Buffer.from(data.slice(prefix.length), 'base64');
    if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('buu lite: captureVisibleTab did not return a PNG');
    if (path) await writeFile(path, png);
    return png;
  }

  waitForTimeout(ms: number) { return delay(ms); }

  async waitForLoadState(state = 'load', options: Timeout = {}) {
    if (state !== 'load' && state !== 'domcontentloaded') throw new Error('buu lite: load states are load and domcontentloaded');
    const timeout = timeoutOf(options);
    const deadline = Date.now() + timeout;
    for (;;) {
      const { status, url } = await this.#info();
      if (status === 'complete' || (state === 'domcontentloaded' && url !== 'about:blank' && await this.#exec('ready'))) return;
      if (Date.now() >= deadline) throw new Error(`buu lite: waiting for ${state} timed out after ${timeout} ms`);
      await delay(100);
    }
  }

  async waitForSelector(selector: string, options: WaitOptions = {}) {
    const locator = this.locator(selector);
    await locator.waitFor(options);
    return options.state === 'hidden' || options.state === 'detached' ? null : locator;
  }

  #locator(selector: Selector) {
    return new LiteLocator((op, args, timeout) => this.#exec(op, args, timeout), [selector]);
  }

  locator(value: string) { return this.#locator({ kind: 'css', value }); }
  getByRole(value: string, options: NameOptions & { name?: string } = {}) { return this.#locator({ ...options, kind: 'role', value }); }
  getByText(value: string, options: NameOptions = {}) { return this.#locator({ ...options, kind: 'text', value }); }
  getByLabel(value: string, options: NameOptions = {}) { return this.#locator({ ...options, kind: 'label', value }); }
  getByPlaceholder(value: string, options: NameOptions = {}) { return this.#locator({ ...options, kind: 'placeholder', value }); }
  click(selector: string, options?: Timeout) { return this.locator(selector).click(options); }
  fill(selector: string, value: string, options?: Timeout) { return this.locator(selector).fill(value, options); }
  press(selector: string, key: string, options?: Timeout) { return this.locator(selector).press(key, options); }
  selectOption(selector: string, value: SelectOption | SelectOption[] | null, options?: Timeout) {
    return this.locator(selector).selectOption(value, options);
  }
  check(selector: string, options?: Timeout) { return this.locator(selector).check(options); }
  textContent(selector: string, options?: Timeout) { return this.locator(selector).textContent(options); }
  innerText(selector: string, options?: Timeout) { return this.locator(selector).innerText(options); }
  inputValue(selector: string, options?: Timeout) { return this.locator(selector).inputValue(options); }
}

class LiteLocator {
  #exec: LocatorExec;
  #selectors: Selector[];

  constructor(exec: LocatorExec, selectors: Selector[]) {
    this.#exec = exec;
    this.#selectors = selectors;
  }

  #run(op: string, args: Record<string, unknown> = {}, options: Timeout = {}, strict = true) {
    return this.#exec(op, { ...args, strict, selectors: this.#selectors }, timeoutOf(options));
  }

  click(options?: Timeout) { return this.#run('click', {}, options); }
  fill(value: string, options?: Timeout) { return this.#run('fill', { value }, options); }
  press(key: string, options?: Timeout) { return this.#run('press', { key }, options); }
  selectOption(value: SelectOption | SelectOption[] | null, options?: Timeout) { return this.#run('select', { value }, options); }
  check(options?: Timeout) { return this.#run('check', {}, options); }
  textContent(options?: Timeout) { return this.#run('query', { field: 'textContent' }, options); }
  innerText(options?: Timeout) { return this.#run('query', { field: 'innerText' }, options); }
  inputValue(options?: Timeout) { return this.#run('query', { field: 'value' }, options); }
  getAttribute(name: string, options?: Timeout) { return this.#run('query', { field: 'attribute', name }, options); }
  boundingBox(options?: Timeout) { return this.#run('query', { field: 'boundingBox' }, options); }
  count(): Promise<number> { return this.#run('query', { field: 'count' }, { timeout: 0 }, false); }
  isVisible(): Promise<boolean> { return this.#run('query', { field: 'visible' }, { timeout: 0 }, false); }
  scrollIntoViewIfNeeded(options?: Timeout) { return this.#run('scroll', {}, options); }
  ariaSnapshot(options?: Timeout) { return this.#run('snapshot', {}, options); }
  async waitFor(options: WaitOptions = {}) { await this.#run('waitFor', { state: options.state ?? 'visible' }, options, false); }

  locator(value: string) { return new LiteLocator(this.#exec, [...this.#selectors, { kind: 'css', value }]); }
  nth(index: number) {
    if (!Number.isInteger(index)) throw new Error('buu lite: nth requires an integer');
    const last = this.#selectors.at(-1)!;
    return new LiteLocator(this.#exec, [...this.#selectors.slice(0, -1), { ...last, indices: [...(last.indices ?? []), index] }]);
  }
  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  async all() { return Array.from({ length: await this.count() }, (_, index) => this.nth(index)); }
}
