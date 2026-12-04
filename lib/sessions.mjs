import { loadSessionSettings, sessionSettingsView, saveSessionSettings, importLegacySessionSettings } from './session-settings.mjs';
import { rewriteSessionAI, testSessionAI } from './session-ai.mjs';
// Session operations are isolated from persona activation/configuration writes.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, openSync, closeSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { ROOT, isCompiled, readResource } from './root.mjs';
import { dataHome } from './home.mjs';

const engineFiles = ['__init__.py','bridge.py','file_ops.py', ...['__init__','constants','detector','formats','parser','patcher','sqlite_adapter','thread_history','session_titles'].map(f => `core/${f}.py`)];
const error = (message, status = 503) => Object.assign(new Error(message), { statusCode: status });
let pythonProbe;
function run(command, args, input, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AGENT_PURGE_HOME: dataHome(), PYTHONIOENCODING: 'utf-8' };
    delete env.PYTHONHOME; delete env.PYTHONPATH;
    const child = spawn(command, args, { stdio: ['pipe','pipe','pipe'], windowsHide: true, env });
    let bytes = 0, stderr = '', output = [], settled = false;
    const finish = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(error('会话操作超时；请重新加载并检查备份记录')); }, timeout);
    child.on('error', err => finish(err));
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) { child.kill(); finish(error('会话数据超过 64 MiB，请使用原工具处理此会话')); }
      else output.push(chunk);
    });
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString(); });
    child.on('close', code => code === 0 ? finish(null, Buffer.concat(output).toString('utf8')) : finish(error(`会话引擎退出 (${code})：${stderr.slice(0, 1000)}`)));
    child.stdin.end(JSON.stringify(input));
  });
}
async function python() {
  pythonProbe ??= (async () => {
    const candidates = process.env.AGENT_PURGE_PYTHON ? [[process.env.AGENT_PURGE_PYTHON, []]]
      : [['python3', []], ['python', []], ...(process.platform === 'win32' ? [['py', ['-3']]] : [])];
    for (const [cmd, prefix] of candidates) {
      try {
        await run(cmd, [...prefix, '-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3,9) else 1)'], {}, 10000);
        return { cmd, prefix };
      } catch { /* next interpreter */ }
    }
    throw error('会话管理需要 Python 3.9+。安装后重启后端，或通过 AGENT_PURGE_PYTHON 指定解释器；人设配置不受影响。');
  })();
  return pythonProbe;
}
function enginePath() {
  if (!isCompiled()) return join(ROOT, 'session_engine', 'bridge.py');
  const files = engineFiles.map(name => [name, readResource(`session_engine/${name}`)]);
  const hash = createHash('sha256'); for (const [name, bytes] of files) hash.update(name).update(bytes);
  const home = dataHome(); mkdirSync(home, {recursive:true, mode:0o700});
  const root = join(realpathSync(home), 'session-engines', hash.digest('hex'));
  for (const [name, bytes] of files) {
    const file = join(root, 'session_engine', name);
    for (let p = file; p !== dirname(realpathSync(home)); p = dirname(p)) {
      try { if (lstatSync(p).isSymbolicLink()) throw error('会话引擎缓存不能是符号链接'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    let same = false; try { same = readFileSync(file).equals(bytes); } catch {}
    if (!same) writeFileSync(file, bytes, { mode: 0o600 });
  }
  return join(root, 'session_engine', 'bridge.py');
}
async function withSessionLock(fn) {
  const dir = dataHome(); mkdirSync(dir, { recursive: true });
  const lock = join(dir, '.sessions.lock');
  let fd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fd = openSync(lock, 'wx', 0o600); writeFileSync(fd, String(process.pid)); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid; try { pid = Number(readFileSync(lock, 'utf8')); } catch {}
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); throw error('另一项会话修改正在进行，请稍后重试', 409); }
        catch (probeError) { if (probeError.code !== 'ESRCH') throw probeError; }
        try { unlinkSync(lock); } catch {}
      } else throw error('会话操作锁正在初始化，请稍后重试', 409);
    }
  }
  if (fd === undefined) throw error('无法获取会话修改锁', 409);
  try { return await fn(); } finally { closeSync(fd); unlinkSync(lock); }
}
export async function sessionAction(action, payload = {}) {
  if (action === 'settings') return sessionSettingsView();
  if (action === 'save-settings') return saveSessionSettings(payload);
  if (action === 'import-settings') return importLegacySessionSettings(payload.expected_revision);
  if (action === 'ai-test') return testSessionAI(loadSessionSettings());
  if (action === 'ai-rewrite') {
    const settings = loadSessionSettings();
    if (!settings.ai_enabled || !settings.ai_endpoint || !settings.ai_model) throw error('请先启用、配置并保存 AI 改写设置', 400);
    const context = await sessionAction('rewrite-context', payload);
    const result = await rewriteSessionAI(settings, context);
    // An actively growing session must not receive stale generated drafts.
    await sessionAction('rewrite-context', payload);
    return result;
  }
  if (!['status','list','detail','preview','patch','backups','restore','rewrite-context'].includes(action)) throw error('未知会话操作', 404);
  const invoke = async () => {
    const settings = loadSessionSettings();
    const defaults = { keywords: [...settings.custom_keywords.zh, ...settings.custom_keywords.en], replacement: settings.mock_response, clean_reasoning: settings.clean_reasoning };
    const { cmd, prefix } = await python();
    const raw = await run(cmd, [...prefix, '-I', '-B', enginePath()], { ...defaults, ...payload, action });
    let value; try { value = JSON.parse(raw); } catch { throw error('会话引擎返回了无效 JSON'); }
    if (value.error) throw error(value.error, [400,404,409,413,500,503].includes(value.status) ? value.status : 500);
    if (action === 'status') value.replacement = settings.mock_response;
    return value;
  };
  if (action === 'status') {
    try { return await invoke(); } catch (e) { return { available: false, reason: e.message }; }
  }
  return ['patch','restore'].includes(action) ? withSessionLock(invoke) : invoke();
}
