import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isolatedEnv } from '../lib/environment.mjs';
import { APP_NAME, CLI_NAME, NPM_PACKAGE, NPM_INSTALL_COMMAND, NPM_UPDATES_ENABLED } from '../lib/brand.mjs';
import { NPM_REGISTRY, NPM_MIRROR, checkNpmVersion } from '../lib/update.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const run = (entry, args, env) => {
  const result = spawnSync(process.execPath, [resolve(entry), ...args], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
};

test('branding, package metadata, lockfile and npm updates use the same new package', () => {
  assert.equal(APP_NAME, 'Agent Workbench');
  assert.equal(CLI_NAME, 'agent-workbench');
  assert.equal(pkg.name, CLI_NAME);
  assert.equal(NPM_PACKAGE, pkg.name);
  assert.equal(NPM_INSTALL_COMMAND, 'npm install -g agent-workbench@latest');
  for (const endpoint of [NPM_REGISTRY, NPM_MIRROR]) assert.equal(new URL(endpoint).pathname, '/agent-workbench/latest');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.deepEqual(lock.packages[''].bin, pkg.bin);
  assert.deepEqual(Object.keys(pkg.bin).sort(), ['agent-purge', 'agent-workbench']);
});

test('new and legacy help are identical, branded, bilingual and do not initialize data', () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-help-'));
  try {
    const env = isolatedEnv(root);
    for (const [locale, phrase] of [['zh_CN.UTF-8', /本地人设、规则与会话管理平台/], ['en_US.UTF-8', /Local personas, rules and session management/]]) {
      const outputs = Object.values(pkg.bin).map(entry => run(entry, ['--help'], { ...env, LANG: locale, LC_ALL: locale }));
      assert.equal(outputs[0], outputs[1]);
      assert.match(outputs[0], /^Agent Workbench/m);
      assert.match(outputs[0], phrase);
      assert.match(outputs[0], /agent-workbench web/);
      assert.match(outputs[0], /agent-purge/);
      assert.match(outputs[0], /Python 3\.9\+/);
    }
    assert.deepEqual(readdirSync(env.AGENT_PURGE_HOME), []);
    assert.deepEqual(readdirSync(env.AGENT_PURGE_JOURNAL_DIR), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('both commands share existing personas and state without moving data', () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-shared-data-'));
  try {
    const env = { ...isolatedEnv(root), LANG: 'en_US.UTF-8' };
    const home = env.AGENT_PURGE_HOME;
    mkdirSync(join(home, 'personas'), { recursive: true });
    writeFileSync(join(home, 'personas', 'fixture.md'), '---\nid: fixture\nname: Existing persona\n---\nEXISTING_BODY');
    run(pkg.bin['agent-workbench'], ['use', 'fixture'], env);
    const state = readFileSync(join(home, 'state.json'), 'utf8');
    assert.equal(JSON.parse(state).persona, 'fixture');
    const oldList = run(pkg.bin['agent-purge'], ['ls'], env);
    const newList = run(pkg.bin['agent-workbench'], ['ls'], env);
    assert.equal(newList, oldList);
    assert.match(newList, /Existing persona/);
    assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), state);
    assert.equal(existsSync(join(env.HOME, '.agent-workbench')), false);
    // The default path also stays legacy when no explicit override is present.
    delete env.AGENT_PURGE_HOME;
    const code = `import { dataHome } from ${JSON.stringify(pathToFileURL(resolve('lib/home.mjs')).href)}; console.log(dataHome());`;
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), join(env.HOME, '.agent-purge'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unpublished rename never checks or installs an unrelated same-name npm package', async t => {
  assert.equal(NPM_UPDATES_ENABLED, false);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not fetch'); });
  const result = await checkNpmVersion();
  assert.equal(result.enabled, false);
  assert.equal(result.hasUpdate, false);
  assert.equal(result.latest, pkg.version);
  assert.equal(calls, 0);
});
