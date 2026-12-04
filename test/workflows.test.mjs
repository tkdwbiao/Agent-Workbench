import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compiledAssets, writeCompiledEntry } from '../scripts/build-common.mjs';
import { validateReleaseTag } from '../scripts/check-release.mjs';
import { GITHUB_REPO, RELEASES_API, RELEASES_PAGE } from '../lib/update.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('current repository owns metadata, downloads and documentation links', () => {
  assert.equal(GITHUB_REPO, 'tkdwbiao/Agent-Workbench');
  assert.equal(pkg.repository.url, `git+https://github.com/${GITHUB_REPO}.git`);
  assert.equal(pkg.homepage, `https://github.com/${GITHUB_REPO}#readme`);
  assert.equal(pkg.bugs.url, `https://github.com/${GITHUB_REPO}/issues`);
  assert.equal(RELEASES_API, `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
  assert.equal(RELEASES_PAGE, `https://github.com/${GITHUB_REPO}/releases/latest`);
  const docs = read('docs/.vitepress/config.mts');
  assert.match(docs, /base: "\/Agent-Workbench\/"/);
  assert.match(docs, /https:\/\/tkdwbiao\.github\.io\/Agent-Workbench\//);
  assert.doesNotMatch(docs, /ZiChuanLan|zichuanlan/);
});

test('release tag validation fails before builds for missing, mismatched or injected tags', () => {
  assert.equal(validateReleaseTag(`v${pkg.version}`, pkg.version), pkg.version);
  assert.equal(validateReleaseTag('v1.2.3-beta.1', '1.2.3-beta.1'), '1.2.3-beta.1');
  for (const tag of [undefined, '', 'main', pkg.version, 'v9.9.9', `v${pkg.version}; echo bad`]) {
    assert.throws(() => validateReleaseTag(tag, pkg.version), /package.json/);
  }
  const result = spawnSync(process.execPath, ['scripts/check-release.mjs'], {
    encoding: 'utf8', env: { ...process.env, RELEASE_TAG: 'main' },
  });
  assert.equal(result.status, 1);
});

test('GitHub releases do not require npm credentials or publish an upstream package', () => {
  const workflow = read('.github/workflows/release.yml');
  assert.doesNotMatch(workflow, /NPM_TOKEN|npm publish|npm view|id-token: write/);
  assert.match(workflow, /verify:\s+needs: validate/);
  assert.match(workflow, /version="\$\(node scripts\/check-release\.mjs\)"/);
  assert.match(workflow, /release-assets\/out\/package\/agent-workbench-\$VERSION\.tgz/);
  assert.match(workflow, /--title "Agent Workbench v\$VERSION"/);
  assert.match(workflow, /CREATE_NOTES=\("--generate-notes"\)/);
  assert.match(workflow, /EDIT_NOTES=\(\)/);
  assert.match(workflow, /release-assets\/dist\/agent-workbench-\$VERSION\.tgz/);
  for (const file of ['test.yml', 'release.yml', 'release-check.yml']) {
    assert.match(read(`.github/workflows/${file}`), /uses: actions\/setup-python@/);
  }
  assert.match(read('.github/workflows/release-check.yml'), /'session_engine\/\*\*'/);
});

test('CI retains matrix test logs while propagating pipeline failures', () => {
  const workflow = read('.github/workflows/test.yml');
  assert.match(workflow, /set -euo pipefail/);
  assert.match(workflow, /npm test 2>&1 \| tee out\/ci\/unit-tests\.log/);
  assert.match(workflow, /name: Retain test output\s+if: always\(\)/);
  assert.ok(workflow.includes('name: test-logs-${{ matrix.os }}-node-${{ matrix.node }}'));
});

for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`documentation checks run without Pages and deployments require explicit opt-in (${name})`, () => {
    const workflow = read('.github/workflows/docs.yml').replace(/\r?\n/g, newline);
    assert.match(workflow, /pull_request:/);
    assert.match(workflow, /default: false/);
    assert.match(workflow, /run: npm ci --ignore-scripts/);
    const deployStart = workflow.search(/\r?\n  deploy:\r?\n/);
    assert.notEqual(deployStart, -1, 'the deploy job must exist with either checkout line ending');
    const deploy = workflow.slice(deployStart);
    assert.match(deploy, /if: github.event_name != 'pull_request' && \(vars.DEPLOY_DOCS == 'true' \|\| inputs.deploy == true\)/);
    assert.match(deploy, /pages: write/);
    assert.doesNotMatch(workflow.slice(0, deployStart), /pages: write|id-token: write|uses: actions\/configure-pages/);
  });
}

test('all standalone targets stage the complete session resources without basename collisions', () => {
  const work = mkdtempSync(join(tmpdir(), 'aw-compiled-resources-'));
  try {
    const assets = compiledAssets(resolve('.'));
    for (const file of ['LICENSE', 'web/sessions.js', 'web/session-model.mjs',
      'session_engine/bridge.py', 'session_engine/NOTICE.md', 'session_engine/core/__init__.py',
      'session_engine/__init__.py', 'session_engine/core/session_titles.py']) {
      assert.ok(assets.includes(file), file);
    }
    assert.equal(assets.some(file => file.endsWith('.pyc') || file.includes('__pycache__')), false);
    const entry = join(work, 'entry.mjs');
    writeCompiledEntry(resolve('.'), entry, work, assets);
    const generated = readFileSync(entry, 'utf8');
    const imports = [...generated.matchAll(/^import a\d+ from (".*") with/gm)].map(match => JSON.parse(match[1]));
    assert.equal(imports.length, assets.length);
    assert.equal(new Set(imports.map(file => basename(file))).size, imports.length);
    imports.forEach((file, index) => {
      assert.ok(existsSync(file), file);
      assert.equal(readFileSync(file).equals(readFileSync(resolve(assets[index]))), true, assets[index]);
    });
    assert.ok(generated.includes('"web/sessions.js":'));
    assert.throws(() => writeCompiledEntry(resolve('.'), entry, work, ['LICENSE', 'LICENSE']), /内嵌资源重名/);
    for (const file of ['build-exe.mjs', 'build-dmg.mjs', 'build-linux.mjs']) {
      const script = read(`scripts/${file}`);
      assert.match(script, /const assets = compiledAssets\(ROOT\)/);
      assert.match(script, /writeCompiledEntry\(ROOT, ENTRY, buildTemp, assets\)/);
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
});
