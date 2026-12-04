"""One JSON request/response over stdio; no network, no third-party packages."""
from __future__ import annotations

import copy
import difflib
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import uuid
from contextlib import closing
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from session_engine.core.constants import MOCK_RESPONSE, REFUSAL_KEYWORDS
from session_engine.core.detector import RefusalDetector
from session_engine.core.formats import SessionFormat, get_format_strategy
from session_engine.core.parser import SessionParser
from session_engine.core.patcher import ChangeDetail, clean_session_jsonl, group_assistant_messages
from session_engine.core.sqlite_adapter import OpenCodeDBAdapter
from session_engine.core.thread_history import thread_id_from_path, sync_cleaned_codex_session
from session_engine.file_ops import atomic_write_bytes, atomic_write_json, require_regular_or_missing


class RequestError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def digest(value):
    if not isinstance(value, bytes):
        value = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    return hashlib.sha256(value).hexdigest()


def paths():
    home = Path.home()
    codex = Path(os.environ.get('CODEX_HOME') or home / '.codex').expanduser().resolve()
    claude = Path(os.environ.get('CLAUDE_CONFIG_DIR') or home / '.claude').expanduser().resolve()
    oc = Path(os.environ.get('AGENT_PURGE_OPENCODE_DB') or Path(os.environ.get('XDG_DATA_HOME') or home / '.local/share') / 'opencode/opencode.db').expanduser().absolute()
    return codex, claude, oc


def projection_db():
    return Path(os.environ.get('CODEX_THREAD_HISTORY_DB') or paths()[0] / 'thread_history_1.sqlite')


def connect(path, readonly=True):
    if require_regular_or_missing(path) is None:
        raise RequestError('会话数据库已不存在，请刷新列表', 409)
    conn = sqlite3.connect(Path(path).resolve().as_uri() + ('?mode=ro' if readonly else '?mode=rw'), uri=True, timeout=3)
    conn.row_factory = sqlite3.Row
    return conn


def table_rows(conn, table, column, value):
    if not conn.execute('SELECT 1 FROM sqlite_master WHERE type="table" AND name=?', (table,)).fetchone():
        return []
    return sorted((dict(r) for r in conn.execute(f'SELECT * FROM "{table}" WHERE "{column}"=?', (value,))), key=lambda r: json.dumps(r, sort_keys=True))


def projection(entry):
    path = projection_db()
    tid = thread_id_from_path(entry['path'])
    if entry['format'] != 'codex' or not tid or not path.exists():
        return None
    with closing(connect(path)) as conn:
        conn.execute('BEGIN')
        return {'thread_id': tid, 'thread_items': table_rows(conn, 'thread_items', 'thread_id', tid),
                'thread_history_projection_state': table_rows(conn, 'thread_history_projection_state', 'thread_id', tid)}


def insert_rows(conn, table, rows):
    for row in rows:
        columns = ','.join('"' + c.replace('"', '""') + '"' for c in row)
        conn.execute(f'INSERT INTO "{table}" ({columns}) VALUES ({",".join("?" for _ in row)})', tuple(row.values()))


def restore_projection(conn, snapshot):
    if snapshot is None:
        return
    for table in ('thread_items', 'thread_history_projection_state'):
        if conn.execute('SELECT 1 FROM sqlite_master WHERE type="table" AND name=?', (table,)).fetchone():
            conn.execute(f'DELETE FROM "{table}" WHERE thread_id=?', (snapshot['thread_id'],))
            insert_rows(conn, table, snapshot[table])


def inventory(scan=False, keywords=None, modified_since=None, scan_ids=None):
    if modified_since is not None and (type(modified_since) not in (int, float) or not math.isfinite(modified_since) or modified_since < 0):
        raise RequestError('会话起始时间应为有效的 Unix 秒时间戳')
    if scan_ids is not None and (not isinstance(scan_ids, list) or len(scan_ids) > 500 or
                                any(not isinstance(key, str) or not re.fullmatch(r'[a-f0-9]{64}', key) for key in scan_ids) or
                                len(set(scan_ids)) != len(scan_ids)):
        raise RequestError('检测选区应为最多 500 个不同的会话标识')
    codex, claude, oc = paths()
    sessions, warnings = [], []
    for root, fmt in ((codex / 'sessions', SessionFormat.CODEX), (codex / 'archived_sessions', SessionFormat.CODEX), (claude / 'projects', SessionFormat.CLAUDE_CODE)):
        for info in SessionParser(str(root), fmt).list_sessions(modified_since=modified_since):
            path = Path(info.path)
            if path.is_symlink() or not path.resolve().is_relative_to(root):
                continue
            # Refuse symlinked subdirectories as well as symlinked files.
            if any(p.is_symlink() for p in path.parents if p != root and root in p.parents):
                continue
            session_id = (thread_id_from_path(str(path)) if fmt == SessionFormat.CODEX else path.stem) or path.stem
            row = dict(path=str(path), format=fmt.value, title=info.title or session_id, session_id=session_id,
                       named=bool(info.title), archived=root == codex / 'archived_sessions',
                       mtime=info.mtime, updated=info.mtime_str, project=info.project_path or '', size=info.size)
            row['id'] = digest([fmt.value, row['path']])
            sessions.append(row)
    if oc.exists():
        try:
            require_regular_or_missing(oc)
            for info in OpenCodeDBAdapter(str(oc)).list_sessions(modified_since=modified_since):
                sessions.append(dict(id=digest(['opencode', str(oc), info['session_id']]), format='opencode',
                                     path=str(oc), session_id=info['session_id'], title=info['title'] or info['session_id'],
                                     named=bool(info['title']), archived=False, mtime=info['mtime'], updated=info['mtime_str'], project=info['project_path'], size=0))
        except (OSError, sqlite3.Error, ValueError) as exc:
            warnings.append('OpenCode: ' + str(exc))
    for entry in sessions:
        directory = Path(os.environ['AGENT_PURGE_HOME']) / 'session-backups' / entry['id']
        entry['has_backup'] = directory.is_dir() and not directory.is_symlink() and any(directory.glob('*/manifest.json'))
    if scan:
        detector = make_detector(keywords)
        targets = set(scan_ids) if scan_ids is not None else None
        for entry in sessions:
            if targets is not None and entry['id'] not in targets:
                continue
            try:
                loaded = load(entry, include_projection=False)
                counts = scan_counts(loaded['rows'], SessionFormat(entry['format']), detector)
                entry['detected'] = counts['detected']
                entry['reasoning'] = counts['reasoning']
            except Exception as exc:
                entry['scan_error'] = str(exc)
    return sorted(sessions, key=lambda row: row['mtime'], reverse=True), warnings


def resolve(key):
    if not isinstance(key, str) or not re.fullmatch(r'[a-f0-9]{64}', key):
        raise RequestError('会话标识无效')
    for entry in inventory()[0]:
        if entry['id'] == key:
            return entry
    raise RequestError('会话不存在，请刷新列表', 404)


def strict_parse(raw):
    rows, raw_lines = [], raw.decode('utf-8').splitlines(keepends=True)
    for num, line in enumerate(raw_lines, 1):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
            if not isinstance(value, dict) or '_line_num' in value:
                raise ValueError('record must be an object without reserved _line_num')
        except ValueError as exc:
            raise RequestError(f'第 {num} 行损坏；未修改原文件：{exc}')
        value['_line_num'] = num
        rows.append(value)
    return rows, raw_lines


def oc_snapshot(conn, sid):
    return {table: table_rows(conn, table, 'id' if table == 'session' else 'session_id', sid)
            for table in ('session', 'message', 'part')}


def snapshot_rows(snapshot):
    rows = []
    for msg in sorted(snapshot['message'], key=lambda r: (r['time_created'], r['id'])):
        role = json.loads(msg['data']).get('role', 'unknown')
        content, meta = [], []
        for part in sorted((p for p in snapshot['part'] if p['message_id'] == msg['id']), key=lambda r: r['id']):
            data = json.loads(part['data'])
            kind = data.get('type')
            meta.append({'id': part['id'], 'type': kind})
            content.append({'type': 'thinking' if kind == 'reasoning' else kind, 'text': data.get('text', '')})
        rows.append({'type': role, 'message': {'role': role, 'content': content}, '_oc_msg_id': msg['id'], '_oc_parts': meta, '_line_num': len(rows) + 1})
    return rows


def load(entry, include_projection=True):
    if entry['format'] == 'opencode':
        with closing(connect(entry['path'])) as conn:
            conn.execute('BEGIN')
            snapshot = oc_snapshot(conn, entry['session_id'])
        return dict(rows=snapshot_rows(snapshot), snapshot=snapshot, revision=digest(snapshot))
    require_regular_or_missing(entry['path'])
    raw = Path(entry['path']).read_bytes()
    rows, raw_lines = strict_parse(raw)
    proj = projection(entry) if include_projection else None
    return dict(rows=rows, raw=raw, raw_lines=raw_lines, projection=proj, revision=digest([digest(raw), proj]))


def make_detector(keywords):
    if keywords is None:
        keywords = []
    if not isinstance(keywords, list) or len(keywords) > 200 or any(not isinstance(k, str) or not k.strip() or len(k) > 500 for k in keywords):
        raise RequestError('自定义规则应为非空关键词列表（最多 200 项）')
    return RefusalDetector({'custom': keywords})


def user_container(row, fmt):
    if fmt != SessionFormat.CODEX:
        return row.get('message') if row.get('type') == 'user' else None
    payload = row.get('payload') or {}
    if row.get('type') == 'response_item' and payload.get('role') == 'user':
        return payload
    if row.get('type') == 'event_msg':
        if payload.get('type') == 'user_message':
            return payload
        item = payload.get('item') or {}
        if payload.get('type') == 'item_completed' and item.get('type') in ('UserMessage', 'userMessage'):
            return item
    return None


def user_text(row, fmt):
    container = user_container(row, fmt)
    if not isinstance(container, dict):
        return ''
    if fmt == SessionFormat.CODEX and row.get('type') == 'event_msg' and (row.get('payload') or {}).get('type') == 'user_message':
        content = container.get('message')
    else:
        content = container.get('content')
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    return '\n'.join(b.get('text', '') for b in content if isinstance(b, dict)
                     and b.get('type') in ('input_text', 'text', 'Text') and isinstance(b.get('text'), str))


def user_groups(rows, fmt, include_empty=False):
    groups, previous = [], None
    assistant_lines = {rows[i]['_line_num'] for g in group_assistant_messages(rows, fmt) for i in [g['primary'], *g['companions']]}
    for index, row in enumerate(rows):
        payload = row.get('payload') or {}
        if row['_line_num'] in assistant_lines or (row.get('type') == 'event_msg' and isinstance(payload, dict) and payload.get('type') in ('task_started', 'turn_started')):
            previous = None
        content = user_text(row, fmt)
        if not isinstance(user_container(row, fmt), dict) or (not content and not include_empty):
            continue
        container = user_container(row, fmt)
        item_id = str(container.get('id') or '') if fmt == SessionFormat.CODEX else ''
        kind = row.get('type') if fmt == SessionFormat.CODEX else 'user'
        # Codex renders one input from response_item and an event copy, often with different IDs.
        # Pair only complementary copies in the same uninterrupted user segment; never dedupe repeated turns.
        if fmt == SessionFormat.CODEX and previous and content == previous['text'] and kind not in previous['kinds']:
            previous['indexes'].append(index)
            previous['kinds'].add(kind)
            if item_id:
                previous['item_ids'].append(item_id)
            if kind == 'response_item':
                previous['primary'] = index
        else:
            previous = dict(primary=index, indexes=[index], text=content, item_ids=[item_id] if item_id else [], kinds={kind})
            groups.append(previous)
    return groups


def clear_user_text(row, fmt):
    container = user_container(row, fmt)
    if fmt == SessionFormat.CODEX and row.get('type') == 'event_msg' and (row.get('payload') or {}).get('type') == 'user_message':
        container['message'] = ''
        return
    content = container.get('content')
    if isinstance(content, str):
        container['content'] = ''
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get('type') in ('input_text', 'text', 'Text'):
                block['text'] = ''


def reasoning_count(rows, fmt):
    strategy = get_format_strategy(fmt)
    count = len(strategy.get_thinking_items(rows))
    if fmt != SessionFormat.CODEX:
        # One change per message containing thinking, not per thinking block.
        count += sum(isinstance(row.get('message'), dict) and
                     isinstance(row['message'].get('content'), list) and
                     any(isinstance(block, dict) and block.get('type') == 'thinking' for block in row['message']['content'])
                     for row in rows)
    return count


def scan_counts(rows, fmt, detector):
    strategy = get_format_strategy(fmt)
    return dict(detected=sum(any(detector.detect(strategy.extract_text_content(rows[i]))
                                 for i in [group['primary'], *group['companions']])
                             for group in group_assistant_messages(rows, fmt)),
                reasoning=reasoning_count(rows, fmt))


def describe(entry, loaded, detector):
    rows = loaded['rows']
    fmt = SessionFormat(entry['format'])
    strategy = get_format_strategy(fmt)
    messages = []
    for group in group_assistant_messages(rows, fmt):
        nums = [rows[i]['_line_num'] for i in [group['primary'], *group['companions']]]
        text = strategy.extract_text_content(rows[group['primary']])
        messages.append(dict(role='assistant', line=rows[group['primary']]['_line_num'], lines=nums, text=text,
                             detected=any(detector.detect(strategy.extract_text_content(rows[i])) for i in [group['primary'], *group['companions']])))
    for group in user_groups(rows, fmt):
        messages.append(dict(role='user', line=rows[group['primary']]['_line_num'],
                             lines=[rows[i]['_line_num'] for i in group['indexes']], text=group['text']))
    return dict(messages=sorted(messages, key=lambda m: m['line']), detected=sum(m.get('detected', False) for m in messages),
                reasoning=reasoning_count(rows, fmt), revision=loaded['revision'])


def plan(entry, loaded, request):
    detector = make_detector(request.get('keywords'))
    selected = request.get('selected_lines')
    if not isinstance(selected, list) or any(type(n) is not int or n < 1 for n in selected) or len(set(selected)) != len(selected):
        raise RequestError('必须明确提交所选助手回复行号；空列表表示不替换回复')
    allowed = {m['line'] for m in describe(entry, loaded, detector)['messages'] if m['role'] == 'assistant'}
    if not set(selected).issubset(allowed):
        raise RequestError('只能选择助手文本的主记录，请刷新后重试')
    replacements = request.get('replacements', {})
    if not isinstance(replacements, dict) or any(not isinstance(k, str) or not k.isdigit() or int(k) not in selected or not isinstance(v, str) or len(v) > 500000 for k, v in replacements.items()):
        raise RequestError('替换文本必须对应已选回复')
    replacement = request.get('replacement', MOCK_RESPONSE)
    if not isinstance(replacement, str) or len(replacement) > 500000 or type(request.get('clean_reasoning', True)) is not bool:
        raise RequestError('替换文本或推理开关无效')
    rows, modified, changes = clean_session_jsonl(copy.deepcopy(loaded['rows']), detector, show_content=True,
        session_format=SessionFormat(entry['format']), selected_lines=selected, manual_lines=selected,
        clean_reasoning=request.get('clean_reasoning', True), mock_response=replacement,
        replacements={int(k): v for k, v in replacements.items()})
    user_selected = request.get('user_clear_lines', [])
    if not isinstance(user_selected, list) or any(type(n) is not int or n < 1 for n in user_selected) or len(set(user_selected)) != len(user_selected):
        raise RequestError('必须明确提交要清空的用户输入主记录行号')
    fmt = SessionFormat(entry['format'])
    groups = {loaded['rows'][g['primary']]['_line_num']:g for g in user_groups(loaded['rows'], fmt)}
    if not set(user_selected).issubset(groups):
        raise RequestError('只能清空用户文本的主记录，请刷新后重试')
    after = {row['_line_num']:row for row in rows}
    for num in user_selected:
        group = groups[num]
        item_ids = list(group['item_ids'])
        if fmt == SessionFormat.CODEX and loaded.get('projection'):
            projected = loaded['projection']['thread_items']
            user_items = []
            for item in projected:
                data = json.loads(item['item_json'])
                if (item.get('item_type') or data.get('type')) in ('userMessage', 'UserMessage'):
                    user_items.append((item, data))
            if not any(item['item_id'] in item_ids for item, _ in user_items):
                matches = [item['item_id'] for item, data in user_items
                           if user_text({'type':'user','message':data}, SessionFormat.CLAUDE_CODE) == group['text']]
                if len(matches) > 1:
                    raise RequestError('用户输入存在多个相同桌面投影，无法唯一定位；未修改会话', 409)
                if user_items and not matches:
                    raise RequestError('无法定位此条用户输入的桌面投影；未修改会话', 409)
                item_ids.extend(matches)
        nums = [loaded['rows'][i]['_line_num'] for i in group['indexes']]
        for line in nums:
            clear_user_text(after[line], fmt)
        changes.append(ChangeDetail(line_num=num, change_type='clear_user', original_content=group['text'],
                                    new_content='', line_nums=nums, item_ids=item_ids))
        modified = True
    return rows, modified, changes


def serialize(loaded, rows):
    before = {row['_line_num']: row for row in loaded['rows']}
    after = {row['_line_num']: row for row in rows}
    result = []
    for num, raw in enumerate(loaded['raw_lines'], 1):
        if num not in before:
            result.append(raw)
        elif num in after:
            row = after[num]
            # Unchanged records (including unrecognized fields and whitespace) stay byte-identical.
            if row == before[num]:
                result.append(raw)
            else:
                result.append(json.dumps({k: v for k, v in row.items() if k != '_line_num'}, ensure_ascii=False) + ('\r\n' if raw.endswith('\r\n') else '\n'))
    return ''.join(result).encode('utf-8')


def backup_root(entry):
    base = Path(os.environ['AGENT_PURGE_HOME']).expanduser()
    if base.is_symlink():
        raise RequestError('备份主目录不能是符号链接')
    # macOS /var -> /private/var is a system alias, not an untrusted backup child.
    root = base.resolve() / 'session-backups' / entry['id']
    for p in (root, root.parent):
        if p.is_symlink():
            raise RequestError('备份目录不能是符号链接')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    return root


def backup(entry, loaded, kind):
    bid = str(uuid.uuid4())
    directory = backup_root(entry) / bid
    directory.mkdir(mode=0o700)
    manifest = dict(id=bid, session=entry['id'], title=entry['title'], format=entry['format'],
                    created=datetime.now(timezone.utc).isoformat(), kind=kind, status='pending', revision=loaded['revision'])
    if entry['format'] == 'opencode':
        atomic_write_json(directory / 'snapshot.json', loaded['snapshot'])
        manifest['sha'] = digest(loaded['snapshot'])
    else:
        atomic_write_bytes(directory / 'original.jsonl', loaded['raw'])
        atomic_write_json(directory / 'projection.json', loaded['projection'])
        manifest['sha'] = digest([digest(loaded['raw']), loaded['projection']])
    atomic_write_json(directory / 'manifest.json', manifest)
    return directory, manifest


def finish_backup(directory, manifest, status='complete'):
    manifest['status'] = status
    atomic_write_json(directory / 'manifest.json', manifest)
    return manifest


def list_backups(entry):
    result = []
    for child in backup_root(entry).iterdir():
        if child.is_symlink() or not child.is_dir():
            continue
        try:
            require_regular_or_missing(child / 'manifest.json')
            manifest = json.loads((child / 'manifest.json').read_text(encoding='utf-8'))
            if manifest['session'] == entry['id']:
                result.append(manifest)
        except (OSError, ValueError, KeyError):
            continue
    return sorted(result, key=lambda r: r['created'], reverse=True)


def backup_difference(entry, loaded):
    """Read the latest completed preimage; never write or expose raw tool/reasoning data."""
    manifest = next((m for m in list_backups(entry) if m.get('status') == 'complete'), None)
    if not manifest:
        return None
    bid = manifest.get('id')
    if not isinstance(bid, str) or not re.fullmatch(r'[a-f0-9-]{36}', bid):
        raise RequestError('备份标识无效')
    directory = backup_root(entry) / bid
    if directory.is_symlink():
        raise RequestError('备份不能是符号链接')
    if entry['format'] == 'opencode':
        require_regular_or_missing(directory / 'snapshot.json')
        snapshot = json.loads((directory / 'snapshot.json').read_text(encoding='utf-8'))
        sha = digest(snapshot)
        before_rows = snapshot_rows(snapshot)
    else:
        for filename in ('original.jsonl', 'projection.json'):
            require_regular_or_missing(directory / filename)
        raw = (directory / 'original.jsonl').read_bytes()
        proj = json.loads((directory / 'projection.json').read_text(encoding='utf-8'))
        sha = digest([digest(raw), proj])
        before_rows, _ = strict_parse(raw)
    if sha != manifest['sha']:
        raise RequestError('备份校验失败，无法显示历史 Diff')
    fmt = SessionFormat(entry['format'])
    strategy = get_format_strategy(fmt)
    def messages(rows):
        return [(rows[g['primary']]['_line_num'], strategy.extract_text_content(rows[g['primary']]))
                for g in group_assistant_messages(rows, fmt)]
    before, after = messages(before_rows), messages(loaded['rows'])
    changes = []
    matcher = difflib.SequenceMatcher(None, [m[1] for m in before], [m[1] for m in after], autojunk=False)
    for kind, i, j, k, l in matcher.get_opcodes():
        if kind == 'equal':
            continue
        for n in range(max(j-i, l-k)):
            old = before[i+n] if i+n < j else (None, '')
            new = after[k+n] if k+n < l else (None, '')
            changes.append(dict(line_num=old[0] or new[0], change_type='replace', original_content=old[1], new_content=new[1]))
    before_users = user_groups(before_rows, fmt, include_empty=True)
    after_users = user_groups(loaded['rows'], fmt, include_empty=True)
    # Clearing preserves user message structure/order, even when all text is empty.
    if len(before_users) == len(after_users):
        for old, new in zip(before_users, after_users):
            if old['text'] != new['text']:
                changes.append(dict(line_num=before_rows[old['primary']]['_line_num'],
                                    change_type='clear_user' if not new['text'] else 'replace_user',
                                    original_content=old['text'], new_content=new['text']))
    def reasoning_count(rows):
        return len(clean_session_jsonl(copy.deepcopy(rows), make_detector([]), session_format=fmt, selected_lines=[], clean_reasoning=True)[2])
    return dict(backup_id=bid, created=manifest['created'], changes=changes,
                reasoning_removed=max(0, reasoning_count(before_rows)-reasoning_count(loaded['rows'])))


def check_revision(entry, expected, current=None):
    current = current or load(entry)
    if not isinstance(expected, str) or current['revision'] != expected:
        raise RequestError('会话已变化，请重新加载并预览；未覆盖新内容', 409)
    return current


def write_jsonl(entry, raw, proj):
    # Restore only this thread, in a transaction. Preserve a fresh copy for recovery.
    path = projection_db()
    current = Path(entry['path']).read_bytes()
    if proj is None or not path.exists():
        atomic_write_bytes(entry['path'], raw)
        return
    with closing(connect(path, readonly=False)) as conn:
        conn.execute('BEGIN IMMEDIATE')
        try:
            restore_projection(conn, proj)
            atomic_write_bytes(entry['path'], raw)
            conn.commit()
        except Exception:
            conn.rollback()
            atomic_write_bytes(entry['path'], current)
            raise


def patch_opencode(entry, loaded, rows):
    with closing(connect(entry['path'], readonly=False)) as conn:
        conn.execute('BEGIN IMMEDIATE')
        if digest(oc_snapshot(conn, entry['session_id'])) != loaded['revision']:
            raise RequestError('会话已变化，请重新预览', 409)
        originals = {m['_oc_msg_id']: m for m in loaded['rows']}
        for msg in rows:
            original = originals[msg['_oc_msg_id']]
            if msg == original:
                continue
            old_text = get_format_strategy(SessionFormat.OPENCODE).extract_text_content(original)
            new_text = get_format_strategy(SessionFormat.OPENCODE).extract_text_content(msg)
            text_changed = old_text != new_text
            has_thinking = any(p['type'] == 'thinking' for p in msg['message']['content'])
            first = True
            for meta in original['_oc_parts']:
                if meta['type'] == 'reasoning' and not has_thinking:
                    conn.execute('DELETE FROM part WHERE id=? AND session_id=?', (meta['id'], entry['session_id']))
                elif meta['type'] == 'text' and text_changed:
                    part = conn.execute('SELECT data FROM part WHERE id=? AND session_id=?', (meta['id'], entry['session_id'])).fetchone()
                    data = json.loads(part['data'])
                    data['text'] = new_text if first else ''
                    first = False
                    conn.execute('UPDATE part SET data=? WHERE id=? AND session_id=?', (json.dumps(data, ensure_ascii=False), meta['id'], entry['session_id']))
        conn.commit()


def restore_opencode(entry, loaded, snapshot):
    with closing(connect(entry['path'], readonly=False)) as conn:
        conn.execute('BEGIN IMMEDIATE')
        sid = entry['session_id']
        if digest(oc_snapshot(conn, sid)) != loaded['revision']:
            raise RequestError('会话已变化，请重新加载', 409)
        # Do NOT restore the whole database: other sessions must remain untouched.
        for table in ('part', 'message'):
            conn.execute(f'DELETE FROM "{table}" WHERE session_id=?', (sid,))
        for table in ('message', 'part'):
            insert_rows(conn, table, snapshot[table])
        conn.commit()


def handle(request):
    action = request.get('action')
    if action == 'status':
        return dict(available=True, python=sys.version.split()[0], formats=['codex', 'claude_code', 'opencode'], replacement=MOCK_RESPONSE, builtin_keywords=REFUSAL_KEYWORDS,
                    strong_phrases=RefusalDetector.STRONG_REFUSAL_PHRASES, weak_keywords=RefusalDetector.WEAK_REFUSAL_KEYWORDS)
    if action == 'list':
        entries, warnings = inventory(request.get('scan') is True, request.get('keywords'),
                                      modified_since=request.get('modified_since'), scan_ids=request.get('scan_ids'))
        return dict(sessions=entries, warnings=warnings, scanned=request.get('scan') is True)
    entry = resolve(request.get('id'))
    if action == 'backups':
        return dict(backups=list_backups(entry))
    loaded = load(entry)
    if action == 'rewrite-context':
        check_revision(entry, request.get('expected_revision'), loaded)
        selected = request.get('selected_lines')
        if not isinstance(selected, list) or not selected or len(selected) > 20 or any(type(n) is not int for n in selected) or len(set(selected)) != len(selected):
            raise RequestError('AI 改写需明确选择 1–20 条助手回复')
        messages = describe(entry, loaded, make_detector(request.get('keywords')))['messages']
        allowed = {m['line'] for m in messages if m['role'] == 'assistant'}
        if not set(selected).issubset(allowed):
            raise RequestError('AI 改写只能选择助手文本的主记录')
        items = []
        for i, message in enumerate(messages):
            if message['line'] in selected and message['role'] == 'assistant':
                items.append(dict(line_num=message['line'], original=message['text'][:4000],
                                  context=[dict(role=m['role'], content=m['text'][:2000]) for m in messages[max(0, i-5):i]]))
        return dict(revision=loaded['revision'], items=items)
    if action == 'detail':
        result = dict(session=entry, **describe(entry, loaded, make_detector(request.get('keywords'))))
        try:
            result['backup_diff'] = backup_difference(entry, loaded)
        except (OSError, ValueError, KeyError, TypeError) as exc:
            result['backup_diff_error'] = '历史 Diff 不可用：' + str(exc)
        return result
    if action in ('preview', 'patch'):
        check_revision(entry, request.get('expected_revision'), loaded)
        rows, modified, changes = plan(entry, loaded, request)
        output = dict(revision=loaded['revision'], modified=modified, changes=[asdict(c) for c in changes],
                      replacements=sum(c.change_type == 'replace' for c in changes), reasoning=sum(c.change_type in ('delete', 'remove_thinking') for c in changes),
                      user_cleared=sum(c.change_type == 'clear_user' for c in changes))
        # A preview token binds selections, replacement text and reasoning scope to this revision.
        output['preview_token'] = digest([entry['id'], loaded['revision'], output['changes']])
        if action == 'preview':
            return output
        if request.get('preview_token') != output['preview_token']:
            raise RequestError('修改选项已变化，请先重新预览', 409)
        if not modified:
            return dict(**output, backup=None)
        check_revision(entry, loaded['revision'])
        directory, manifest = backup(entry, loaded, 'patch')
        try:
            check_revision(entry, loaded['revision'])
            if entry['format'] == 'opencode':
                patch_opencode(entry, loaded, rows)
            elif entry['format'] == 'codex':
                sync_cleaned_codex_session(entry['path'], serialize(loaded, rows).decode('utf-8'), changes, rows,
                                          old_size=len(loaded['raw']), db_path=str(projection_db()))
            else:
                atomic_write_bytes(entry['path'], serialize(loaded, rows))
        except Exception:
            # Full preimage remains available even when a projection/file write fails.
            finish_backup(directory, manifest, 'recovery')
            raise
        return dict(**output, backup=finish_backup(directory, manifest), new_revision=load(entry)['revision'])
    if action == 'restore':
        check_revision(entry, request.get('expected_revision'), loaded)
        bid = request.get('backup_id')
        if not isinstance(bid, str) or not re.fullmatch(r'[a-f0-9-]{36}', bid):
            raise RequestError('备份标识无效')
        directory = backup_root(entry) / bid
        if directory.is_symlink():
            raise RequestError('备份不能是符号链接')
        for name in ('manifest.json', 'snapshot.json') if entry['format'] == 'opencode' else ('manifest.json', 'original.jsonl', 'projection.json'):
            if require_regular_or_missing(directory / name) is None:
                raise RequestError('备份不完整', 404)
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
        if manifest.get('session') != entry['id']:
            raise RequestError('备份不属于当前会话')
        if entry['format'] == 'opencode':
            snapshot = json.loads((directory / 'snapshot.json').read_text(encoding='utf-8'))
            sha = digest(snapshot)
        else:
            raw = (directory / 'original.jsonl').read_bytes()
            strict_parse(raw)
            proj = json.loads((directory / 'projection.json').read_text(encoding='utf-8'))
            sha = digest([digest(raw), proj])
        if sha != manifest['sha']:
            raise RequestError('备份校验失败，未执行还原')
        recovery_dir, recovery = backup(entry, loaded, 'before-restore')
        check_revision(entry, loaded['revision'])
        if entry['format'] == 'opencode':
            restore_opencode(entry, loaded, snapshot)
        else:
            write_jsonl(entry, raw, proj)
        return dict(restored=True, backup=finish_backup(recovery_dir, recovery), new_revision=load(entry)['revision'])
    raise RequestError('未知会话操作', 404)


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        if sys.version_info < (3, 9):
            raise RequestError('会话管理需要 Python 3.9 或更新版本', 503)
        request = json.loads(sys.stdin.read())
        if not isinstance(request, dict):
            raise RequestError('请求应为 JSON 对象')
        print(json.dumps(handle(request), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'error': str(exc), 'status': getattr(exc, 'status', 500)}, ensure_ascii=False))
