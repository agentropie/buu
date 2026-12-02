import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { extensionId } from '../cli/ext-id.ts';
import { hostManifest, searchExtensionIds } from '../cli/install.ts';

test('merge the fixed ID with source-matched Search IDs and check only enabled IDs in doctor', (t) => {
  const temp = mkdtempSync('/tmp/buu-install-');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = join(temp, 'extension');
  const alias = join(temp, 'alias');
  mkdirSync(source);
  symlinkSync(source, alias);
  const installed = join(temp, 'installed.json');
  const id = 'a'.repeat(32);
  assert.deepEqual(searchExtensionIds({ installed, source }), []);
  writeFileSync(installed, JSON.stringify([
    { id, source: alias, enabled: true },
    { id, source, enabled: true },
    { id: extensionId(), source, enabled: true },
    { id: 'b'.repeat(32), source, enabled: false },
    { id: 'c'.repeat(32), source: temp, enabled: true },
    { id: 'invalid', source, enabled: true },
  ]));
  assert.deepEqual(hostManifest(searchExtensionIds({ installed, source })).allowed_origins, [
    `chrome-extension://${extensionId()}/`,
    `chrome-extension://${id}/`,
    `chrome-extension://${'b'.repeat(32)}/`,
  ]);
  assert.deepEqual(searchExtensionIds({ enabledOnly: true, installed, source }), [id, extensionId()]);
});
