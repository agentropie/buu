import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOST_NAME, binDir, wrapperPath } from '../host/paths.ts';
import { extensionDir, extensionId, repoRoot } from './ext-id.ts';

const SUPPORT = join(homedir(), 'Library', 'Application Support');
const SEARCH_EXTENSIONS = join(SUPPORT, 'Search', 'Extensions', 'installed.json');

export function searchExtensionIds({ enabledOnly = false, installed = SEARCH_EXTENSIONS, source = extensionDir } = {}): string[] {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(installed, 'utf8'));
    source = realpathSync(source);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries.flatMap((entry) => {
    if (typeof entry?.source !== 'string' || typeof entry.id !== 'string' || !/^[a-p]{32}$/.test(entry.id)) return [];
    if (enabledOnly && entry.enabled !== true) return [];
    try {
      return realpathSync(entry.source) === source ? [entry.id as string] : [];
    } catch {
      return [];
    }
  }))];
}

export function searchInstalled(): boolean {
  return existsSync('/Applications/Search.app') || existsSync(SEARCH_EXTENSIONS);
}
// [label, browser data dir relative to Application Support]. Chrome is always installed (Dia reads it too).
export const BROWSER_DIRS: [string, string][] = [
  ['Chrome', 'Google/Chrome'],
  ['Chrome Beta', 'Google/Chrome Beta'],
  ['Chromium', 'Chromium'],
  ['Brave', 'BraveSoftware/Brave-Browser'],
  ['Edge', 'Microsoft Edge'],
];

export function manifestDirs(userDataDir?: string): string[] {
  if (userDataDir) return [join(userDataDir, 'NativeMessagingHosts')];
  return BROWSER_DIRS.filter(([label, rel]) => label === 'Chrome' || existsSync(join(SUPPORT, rel))).map(([, rel]) =>
    join(SUPPORT, rel, 'NativeMessagingHosts'),
  );
}

export function wrapperScript(): string {
  // Chrome starts hosts with a minimal PATH, so the node path must be absolute and stable (not an fnm shim dir).
  const node = realpathSync(process.execPath);
  return `#!/bin/sh\nexec "${node}" "${join(repoRoot, 'host', 'main.ts')}" "$@"\n`;
}

export function hostManifest(searchIds = searchExtensionIds()) {
  return {
    name: HOST_NAME,
    description: 'buu native host',
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: [...new Set([extensionId(), ...searchIds])].map((id) => `chrome-extension://${id}/`),
  };
}

export function install(userDataDir?: string): string[] {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(wrapperPath, wrapperScript());
  chmodSync(wrapperPath, 0o755);
  const written: string[] = [];
  const manifest = JSON.stringify(hostManifest(), null, 2) + '\n';
  for (const dir of manifestDirs(userDataDir)) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${HOST_NAME}.json`);
    writeFileSync(file, manifest);
    written.push(file);
  }
  return written;
}

export function installReport(userDataDir?: string): string {
  const written = install(userDataDir);
  return [
    `host wrapper: ${wrapperPath}`,
    ...written.map((f) => `host manifest: ${f}`),
    `extension id: ${extensionId()}`,
    '',
    `Load unpacked: ${extensionDir}`,
    'Open chrome://extensions, turn on Developer mode, click "Load unpacked", pick that folder.',
  ].join('\n');
}
