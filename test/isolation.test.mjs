import { isolate } from './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataHome } from '../lib/home.mjs';
import { legacySessionSettingsPath } from '../lib/session-settings.mjs';

test('test isolation redirects both JavaScript and native home resolution', () => {
  const previous = process.env.HOME;
  assert.equal(homedir(), previous);
  assert.equal(legacySessionSettingsPath(), join(previous, '.codex-patcher', 'config.json'));
  const root = mkdtempSync(join(tmpdir(), 'ap-native-home-'));
  try {
    isolate(root);
    assert.equal(process.env.HOME, root);
    assert.equal(process.env.USERPROFILE, root);
    assert.equal(homedir(), root, 'os.homedir must never resolve to the real user profile');
    assert.equal(dataHome(), join(root, '.agent-purge'));
    assert.equal(legacySessionSettingsPath(), join(root, '.codex-patcher', 'config.json'));
  } finally {
    isolate(previous);
    rmSync(root, { recursive: true, force: true });
  }
});
