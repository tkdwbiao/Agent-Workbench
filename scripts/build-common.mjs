import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const hashFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');
// Every standalone target needs the same browser and Python session resources.
export function compiledAssets(root) {
  return ['matrix.json', 'package.json', 'LICENSE', 'lib/evidence.mjs',
    'web/ui.html', 'web/session-model.mjs', 'web/sessions.js', 'web/app.js',
    'web/model.mjs', 'web/i18n.mjs', 'web/styles.css',
    ...listFiles(join(root, 'web/assets')).map(file => `web/assets/${file}`),
    ...listFiles(join(root, 'lib/templates/personas')).map(file => `lib/templates/personas/${file}`),
    ...listFiles(join(root, 'session_engine')).filter(file => file.endsWith('.py') || file === 'NOTICE.md').map(file => `session_engine/${file}`)];
}

export function writeCompiledEntry(root, entry, work, assets = compiledAssets(root)) {
  // Bun's file loader flattens basenames. Python packages contain several
  // __init__.py files, so stage them under unique names before compilation.
  const names = new Set();
  const imports = assets.map((file, index) => {
    const name = file.startsWith('session_engine/') ? file.replaceAll('/', '__')
      : file === 'lib/evidence.mjs' ? 'browser-evidence.txt' : file.split('/').pop();
    if (names.has(name)) throw new Error(`内嵌资源重名：${name}`);
    names.add(name);
    let source = join(root, file);
    if (file.startsWith('session_engine/') || file === 'lib/evidence.mjs') {
      source = join(work, name);
      copyFileSync(join(root, file), source);
    }
    return `import a${index} from ${JSON.stringify(source.replaceAll('\\', '/'))} with { type: "file" };`;
  });
  writeFileSync(entry, [...imports,
    `globalThis.__AGENT_PURGE_FILES = {${assets.map((file, index) => `${JSON.stringify(file)}:a${index}`).join(',')}};`,
    `import(${JSON.stringify(join(root, 'bin/agent-purge.mjs').replaceAll('\\', '/'))});`,
  ].join('\n'));
}

export function listFiles(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`发布树包含符号链接：${path}`);
    return entry.isDirectory() ? listFiles(root, path) : [relative(root, path).replaceAll('\\', '/')];
  }).sort();
}
export function runtimeFiles(root) {
  return ['bin','lib','backends','bench'].flatMap(dir => listFiles(join(root,dir)).map(file => `${dir}/${file}`))
    .concat(listFiles(join(root,'session_engine')).filter(file => file.endsWith('.py') || file === 'NOTICE.md').map(file => `session_engine/${file}`))
    .concat(['web/session-model.mjs','web/sessions.js','web/server.mjs','web/ui.html','web/app.js','web/model.mjs','web/i18n.mjs','web/styles.css',...listFiles(join(root,'web','assets')).map(file=>`web/assets/${file}`),'matrix.json','package.json','README.md','CONTRIBUTING.md','LICENSE'])
    .concat(existsSync(join(root,'magpie-plugin','README.md')) ? ['magpie-plugin/README.md'] : [])
    .concat(['docs/reference','docs/guide','docs/images'].flatMap(dir => existsSync(join(root,dir)) ? listFiles(join(root,dir)).map(file => `${dir}/${file}`) : []))
    .concat(['README.en.md','README.ja.md','docs/index.md','docs/releasing.md','docs/LEGAL.md'].filter(file => existsSync(join(root,file)))).sort();
}
export function writeManifest(root, flavor, version, sources = root) {
  const files = Object.fromEntries(listFiles(root).filter(file=>file !== 'build-manifest.json').map(file=>[file,hashFile(join(root,file))]));
  const sourceFiles = Object.fromEntries(runtimeFiles(sources).map(file=>[file,hashFile(join(sources,file))]));
  const manifest = { schema: 1, flavor, version, files, sources: sourceFiles };
  writeFileSync(join(root,'build-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  return manifest;
}
export function readJSON(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`构建 JSON 读取失败：${file}：${error.message}`, { cause: error }); }
}
export function validateThin(root, source) {
  const manifest = readJSON(join(root,'build-manifest.json'));
  const version = readJSON(join(source,'package.json')).version;
  if (manifest.schema !== 1 || manifest.flavor !== 'thin' || manifest.version !== version) throw new Error('瘦包 manifest/版本不匹配，请重新 build:js');
  const files = listFiles(root).filter(file=>file !== 'build-manifest.json');
  if (JSON.stringify(files) !== JSON.stringify(Object.keys(manifest.files).sort())) throw new Error('瘦包文件清单已改变，请重新 build:js');
  for (const file of files) if (hashFile(join(root,file)) !== manifest.files[file]) throw new Error(`瘦包文件已改变：${file}`);
  const current = Object.fromEntries(runtimeFiles(source).map(file=>[file,hashFile(join(source,file))]));
  if (JSON.stringify(current) !== JSON.stringify(manifest.sources)) throw new Error('工作区与瘦包源码不一致，请重新 build:js，随后再 build:setup');
  return manifest;
}
