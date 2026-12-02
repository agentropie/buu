// One kernel per session, using either the Playwright relay or lite RPC.
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { supportsCdp } from './capabilities.ts';
import { LitePage, updateLiteUrl } from './lite.ts';
import { shotsDir } from './paths.ts';

const { session, cdpUrl, browser: browserName } = workerData as { session: string; cdpUrl: string; browser: string };
const lite = !supportsCdp(workerData);
const OUTPUT_CAP = 200 * 1024;
const AGENT_FILE = 'buu-agent.js';
const FRAME_LINE_OFFSET = 2; // lines the Function constructor adds before the agent code

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let current: Page | LitePage | undefined;
const litePages = new Map<number, LitePage>();
const state: Record<string, unknown> = {};
let out: string[] = [];

process.on('unhandledRejection', () => {}); // agent code must not crash the kernel

// Requests from the kernel to the host. The host answers with `{ kres, ok, data?, error? }`.
let nextReq = 1;
const hostPending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
function hostCall(op: string, payload: Record<string, unknown> = {}): Promise<any> {
  const kreq = nextReq++;
  return new Promise((resolve, reject) => {
    hostPending.set(kreq, { resolve, reject });
    parentPort!.postMessage({ kreq, op, payload });
  });
}

function fmt(v: unknown): string {
  return typeof v === 'string' ? v : inspect(v, { depth: 4, breakLength: 120 });
}
function print(...values: unknown[]) {
  out.push(values.map(fmt).join(' '));
}

function litePage(tabId: number, url = ''): LitePage {
  let page = litePages.get(tabId);
  if (!page) {
    page = new LitePage(tabId, url, browserName, hostCall);
    litePages.set(tabId, page);
  }
  return page;
}

async function ensurePage(): Promise<Page | LitePage> {
  if (lite) {
    const ids: number[] = await hostCall('lite.pages');
    for (const id of litePages.keys()) if (!ids.includes(id)) litePages.delete(id);
    if (current instanceof LitePage && litePages.has(current.tabId)) return current;
    if (!ids.length) return newPage();
    current = litePage(ids.at(-1)!);
    return current;
  }
  if (current && !(current instanceof LitePage) && !current.isClosed()) return current;
  const live = context!.pages().filter((p) => !p.isClosed());
  current = live.at(-1) ?? (await context!.newPage());
  return current;
}

async function newPage(): Promise<Page | LitePage> {
  if (lite) {
    const tabId: number = await hostCall('lite.create');
    current = litePage(tabId, 'about:blank');
  } else {
    current = await context!.newPage();
  }
  return current;
}

function usePage(p: Page | LitePage) {
  const belongs = p instanceof LitePage ? litePages.get(p.tabId) === p : context?.pages().includes(p);
  if (!belongs) throw new Error('usePage: page is not in this session');
  current = p;
}

async function shot(opts: Record<string, unknown> = {}) {
  const page = await ensurePage();
  mkdirSync(shotsDir, { recursive: true });
  const re = new RegExp(`^${session.replace(/[.]/g, '\\.')}-(\\d+)\\.png$`);
  let n = 0;
  for (const f of readdirSync(shotsDir)) {
    const m = re.exec(f);
    if (m) n = Math.max(n, Number(m[1]));
  }
  const path = join(shotsDir, `${session}-${n + 1}.png`);
  await page.screenshot({ ...opts, path });
  print(path);
}

/**
 * Ask the user to do a step in the current tab (login, captcha, a permission prompt).
 * Waits for Continue. The call timeout pauses. Throws "handoff timed out" after timeoutMs.
 * `start` runs after the card shows (for a click that opens a prompt).
 */
async function handoff(message: string, opts: { timeoutMs?: number; start?: () => Promise<unknown> } = {}) {
  if (typeof message !== 'string' || !message.trim()) throw new Error('handoff: give the user a message');
  const page = await ensurePage();
  const details = { message, timeoutMs: opts.timeoutMs ?? 600000 };
  if (page instanceof LitePage) {
    await hostCall('handoffBegin', { ...details, tabId: page.tabId });
  } else {
    // The host finds the tab by reading a marker that we set in the page.
    const probe = `buu-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await page.evaluate((t) => {
      (globalThis as any).__buuProbe = t;
    }, probe);
    try {
      await hostCall('handoffBegin', { ...details, probe });
    } finally {
      await page.evaluate(() => {
        delete (globalThis as any).__buuProbe;
      }).catch(() => {});
    }
  }
  let startError: unknown;
  const started = opts.start
    ? Promise.resolve()
        .then(opts.start)
        .catch((e) => {
          startError = e;
          void hostCall('handoffCancel').catch(() => {});
        })
    : undefined;
  try {
    await hostCall('handoffWait');
  } catch (e) {
    throw startError ?? e;
  }
  await started;
  if (page instanceof LitePage) {
    const title = await page.title();
    return { url: page.url(), title };
  }
  return { url: page.url(), title: await page.title() };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...a: string[]) => (g: object) => Promise<unknown>;

function render(result: unknown): string {
  if (result === undefined) return '';
  try {
    const s = JSON.stringify(result, null, 2);
    if (s !== undefined) return s;
  } catch {}
  return inspect(result, { depth: 3, breakLength: 120 });
}

function finish(): string {
  let text = out.join('\n');
  const size = Buffer.byteLength(text);
  if (size > OUTPUT_CAP) {
    text = Buffer.from(text).subarray(0, OUTPUT_CAP).toString('utf8') + `\n[buu: output cut at ${OUTPUT_CAP} of ${size} bytes]`;
  }
  return text;
}

function agentFrame(e: unknown): string | undefined {
  const stack = e instanceof Error ? e.stack : undefined;
  const line = stack?.split('\n').find((l) => l.includes(AGENT_FILE));
  const m = line && new RegExp(`${AGENT_FILE.replace('.', '\\.')}:(\\d+):(\\d+)`).exec(line);
  return m ? `at ${AGENT_FILE}:${Number(m[1]) - FRAME_LINE_OFFSET}:${m[2]}` : undefined;
}

async function runJs(code: string) {
  out = [];
  const page = await ensurePage();
  if (page instanceof LitePage) await page.title();
  const quiet = { log: print, info: print, warn: print, error: print, debug: print };
  const g = {
    get page() {
      return current;
    },
    context,
    browser,
    state,
    print,
    shot,
    handoff,
    newPage,
    usePage,
    console: quiet,
  };
  try {
    const fn = new AsyncFunction('__g', `with (__g) { ${code}\n}\n//# sourceURL=${AGENT_FILE}`);
    const result = await fn(g);
    const r = render(result);
    if (r) out.push(r);
    return { ok: true, output: finish() };
  } catch (e) {
    const name = e instanceof Error && e.name !== 'Error' ? `${e.name}: ` : '';
    const msg = e instanceof Error ? e.message : String(e);
    const frame = agentFrame(e);
    return { ok: false, error: `${name}${msg}${frame ? `\n    ${frame}` : ''}`, output: finish() };
  }
}

async function claim(url: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const pages = context!.pages().filter((p) => !p.isClosed());
    const hit = pages.filter((p) => p.url() === url).at(-1);
    if (hit || (Date.now() > deadline && pages.length)) {
      current = hit ?? pages.at(-1);
      return;
    }
    if (Date.now() > deadline) throw new Error('claimed tab did not show up in the kernel');
    await new Promise((r) => setTimeout(r, 100));
  }
}

parentPort!.on('message', async (m: { id: number; op: string; code?: string; url?: string; tabId?: number; timeoutMs?: number; kres?: number; ok?: boolean; error?: string; data?: unknown }) => {
  if (m.op === 'lite.url') {
    litePages.get(m.tabId!)?.[updateLiteUrl](m.url!);
    return;
  }
  if (m.kres !== undefined) {
    const p = hostPending.get(m.kres);
    hostPending.delete(m.kres);
    if (m.ok) p?.resolve(m.data);
    else p?.reject(new Error(m.error));
    return;
  }
  try {
    let res: object;
    if (m.op === 'init') {
      if (!lite) {
        const { chromium } = await import('playwright-core');
        browser = await chromium.connectOverCDP(cdpUrl, { timeout: m.timeoutMs });
        const ctx = browser.contexts()[0];
        if (!ctx) throw new Error('relay gave no browser context');
        context = ctx;
      }
      res = { ok: true };
    } else if (m.op === 'js') {
      res = await runJs(m.code!);
    } else if (m.op === 'claim') {
      if (lite) current = litePage(m.tabId!, m.url);
      else await claim(m.url!);
      res = { ok: true };
    } else {
      res = { ok: false, error: `unknown op ${m.op}` };
    }
    parentPort!.postMessage({ id: m.id, ...res });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});
