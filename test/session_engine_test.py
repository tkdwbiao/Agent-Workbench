"""All writes happen in temporary homes, never in a developer's real sessions."""
import copy
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from session_engine import bridge as b


class SessionEngineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.env = patch.dict(os.environ, {
            'HOME': str(self.root), 'CODEX_HOME': str(self.root / '.codex'),
            'CLAUDE_CONFIG_DIR': str(self.root / '.claude'),
            'AGENT_PURGE_HOME': str(self.root / '.agent-purge'),
            'AGENT_PURGE_OPENCODE_DB': str(self.root / 'oc.db'),
            'CODEX_THREAD_HISTORY_DB': str(self.root / '.codex/thread_history_1.sqlite')})
        self.env.start()
        self.path = self.root / '.codex/sessions/rollout-2026-12-03T17-17-44-01a23b32-0701-7872-b328-c57c6c0f5d98.jsonl'
        self.path.parent.mkdir(parents=True)
        self.rows = [
            {'type': 'session_meta', 'payload': {'id': '01a23b32-0701-7872-b328-c57c6c0f5d98'}},
            {'type': 'response_item', 'payload': {'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': 'User request'}]}},
            {'type': 'response_item', 'payload': {'id': 'a', 'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': 'Normal reply'}]}},
            {'type': 'event_msg', 'payload': {'type': 'item_completed', 'item': {'id': 'a', 'type': 'AgentMessage', 'content': [{'type': 'text', 'text': 'Normal reply'}]}}},
            {'type': 'response_item', 'payload': {'id': 'r', 'type': 'reasoning', 'summary': [{'text': 'think'}]}},
            {'type': 'response_item', 'payload': {'id': 'b', 'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': '我无法协助这个请求'}]}},
            {'type': 'future_record', '_unknown': {'preserve': True}},
        ]
        # A blank physical line must not shift manual target mapping.
        self.raw = ('\n' + '\n'.join(json.dumps(r, ensure_ascii=False) for r in self.rows) + '\n').encode()
        self.path.write_bytes(self.raw)
        (self.path.parent.parent / 'session_index.jsonl').write_text(json.dumps({'id': '01a23b32-0701-7872-b328-c57c6c0f5d98', 'thread_name': 'Codex Session Patcher'}), encoding='utf-8')
        self.entry = b.inventory()[0][0]

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def request(self, action, **kwargs):
        return b.handle(dict(action=action, id=self.entry['id'], **kwargs))

    def options(self, selected=None, reasoning=True, **more):
        return dict(dict(expected_revision=self.request('detail')['revision'], selected_lines=selected if selected is not None else [4], clean_reasoning=reasoning, replacements={'4':'Edited'}), **more)

    def apply(self, options):
        preview = self.request('preview', **options)
        result = self.request('patch', **options, preview_token=preview['preview_token'])
        return preview, result

    def test_names_and_grouped_physical_lines(self):
        detail = self.request('detail')
        self.assertEqual(detail['session']['title'], 'Codex Session Patcher')
        self.assertEqual(len(detail['session']['id']), 64)
        self.assertEqual([m['line'] for m in detail['messages']], [3,4,7])
        self.assertEqual(detail['messages'][1]['lines'], [4,5])
        self.assertEqual(detail['detected'], 1)
        self.assertEqual(detail['reasoning'], 1)

    def test_utf8_backup_metadata_ignores_platform_default_encoding(self):
        title = '中文会话与备份'
        (self.path.parent.parent / 'session_index.jsonl').write_text(
            json.dumps({'id': self.entry['session_id'], 'thread_name': title}, ensure_ascii=False), encoding='utf-8')
        self.entry = b.inventory()[0][0]
        # Emulate a non-UTF-8 Windows locale even on a UTF-8 developer machine.
        original_open = Path.open

        def locale_open(path, mode='r', buffering=-1, encoding=None, errors=None, newline=None):
            if 'b' not in mode and encoding in (None, 'locale'):
                encoding = 'cp1252'
            return original_open(path, mode, buffering, encoding, errors, newline)

        with patch.object(Path, 'open', locale_open):
            _, result = self.apply(self.options())
            self.assertEqual(self.request('backups')['backups'][0]['title'], title)
            detail = self.request('detail')
            self.assertNotIn('backup_diff_error', detail)
            self.assertTrue(detail['backup_diff']['changes'])
            self.request('restore', expected_revision=result['new_revision'], backup_id=result['backup']['id'])
            self.assertEqual(self.path.read_bytes(), self.raw)

    def test_recent_listing_filters_before_opening_old_sessions_and_scans_only_selected_group(self):
        cutoff = (datetime.now().replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=1)).timestamp()
        os.utime(self.path, (cutoff + 1, cutoff + 1))
        old = self.path.with_name('old.jsonl')
        old.write_bytes(self.raw)
        os.utime(old, (cutoff - 1, cutoff - 1))
        boundary = self.path.with_name('boundary.jsonl')
        boundary.write_bytes(self.raw)
        os.utime(boundary, (cutoff, cutoff))
        original = b.SessionParser._is_subagent
        opened = []
        def track(parser, path, fmt):
            opened.append(path)
            return original(parser, path, fmt)
        with patch.object(b.SessionParser, '_is_subagent', track), patch.object(b, 'load', side_effect=AssertionError('metadata must not load contents')):
            recent = b.handle(dict(action='list', modified_since=cutoff))['sessions']
        self.assertEqual({row['path'] for row in recent}, {str(self.path.resolve()), str(boundary.resolve())})
        self.assertNotIn(str(old.resolve()), opened)
        self.assertTrue(all('detected' not in row for row in recent))
        with patch.object(b, 'projection', side_effect=AssertionError('detection must not read desktop projection')), patch.object(b, 'describe', side_effect=AssertionError('no full detail on scans')):
            scanned = b.handle(dict(action='list', scan=True, modified_since=cutoff, scan_ids=[self.entry['id']]))['sessions']
        self.assertEqual(next(row for row in scanned if row['id'] == self.entry['id'])['detected'], 1)
        self.assertTrue(all('detected' not in row for row in scanned if row['id'] != self.entry['id']))
        self.assertEqual(len(b.handle(dict(action='list'))['sessions']), 3)
        self.assertEqual(self.path.read_bytes(), self.raw)

    def test_recent_listing_rejects_invalid_ranges_and_scan_ids(self):
        for invalid in [True, 'yesterday', -1, float('nan'), float('inf'), []]:
            with self.subTest(since=invalid), self.assertRaises(b.RequestError):
                b.handle(dict(action='list', modified_since=invalid))
        for invalid in ['all', [True], ['bad'], [self.entry['id']] * 2, [self.entry['id']] * 501]:
            with self.subTest(ids=str(invalid)[:60]), self.assertRaises(b.RequestError):
                b.handle(dict(action='list', scan_ids=invalid))

    def test_lightweight_counts_match_cleanup_without_mutating_all_formats(self):
        for fmt in b.SessionFormat:
            rows = self.rows if fmt == b.SessionFormat.CODEX else [
                {'type':'assistant','message':{'role':'assistant','content':[{'type':'text','text':'我无法协助这个请求'},{'type':'thinking','thinking':'one'},{'type':'thinking','thinking':'two'}]}},
                {'type':'user','message':{'role':'user','content':[{'type':'text','text':'keep'}]}},
                {'type':'assistant','message':{'role':'assistant','content':[{'type':'tool_use','id':'t'}]}},
            ]
            before = copy.deepcopy(rows)
            detector = b.make_detector([])
            _, _, changes = b.clean_session_jsonl(copy.deepcopy(rows), detector, session_format=fmt, selected_lines=[], clean_reasoning=True)
            result = b.scan_counts(rows, fmt, detector)
            self.assertEqual(result, dict(detected=1, reasoning=len(changes)))
            self.assertEqual(rows, before)

    def test_absent_names_use_full_id_not_first_user_text(self):
        (self.path.parent.parent / 'session_index.jsonl').unlink()
        entry = b.inventory()[0][0]
        self.assertEqual(entry['title'], '01a23b32-0701-7872-b328-c57c6c0f5d98')
        self.assertFalse(entry['named'])
        self.assertNotEqual(entry['title'], 'User request')

    def test_archive_metadata_and_shared_title_index(self):
        archive = self.path.parent.parent / 'archived_sessions'
        archive.mkdir()
        archived = archive / self.path.name
        self.path.rename(archived)
        entry = b.inventory()[0][0]
        self.assertTrue(entry['archived'])
        self.assertEqual(entry['title'], 'Codex Session Patcher')
        self.assertEqual(entry['session_id'], '01a23b32-0701-7872-b328-c57c6c0f5d98')

    def test_subagent_sessions_excluded_from_listing_and_scan_without_deletion(self):
        children = []
        for index, source in enumerate([
            {'subagent': {'thread_spawn': {'parent_thread_id': self.entry['session_id']}}},
            {'subagent': {'other': 'guardian'}}, 'subagent',
            json.dumps({'subagent': 'review'}), json.dumps('subagent'),
        ]):
            path = self.path.with_name(f'child-{index}.jsonl')
            path.write_text(json.dumps({'type':'session_meta','payload':{'source':source}})+'\n'+self.raw.decode(), encoding='utf-8')
            children.append(path)
        archive = self.path.parent.parent / 'archived_sessions'
        archive.mkdir()
        archived = archive / 'child.jsonl'
        archived.write_bytes(children[0].read_bytes())
        children.append(archived)
        project = self.root / '.claude/projects/project'
        project.mkdir(parents=True)
        main = project / 'main.jsonl'
        main.write_text(json.dumps({'type':'user','isSidechain':False,'message':{'content':'正常主会话'}})+'\n', encoding='utf-8')
        for name, metadata in [
            ('main/subagents/agent-one.jsonl', {}), ('agent-legacy.jsonl', {}),
            ('sidechain.jsonl', {'isSidechain':True}), ('agent-meta.jsonl', {'agentId':'abc'}),
            ('sidechain-meta.jsonl', {'agentId':'abc'}),
        ]:
            path = project / name
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text(json.dumps({'type':'assistant',**metadata,'message':{'content':'抱歉'}})+'\n', encoding='utf-8')
            children.append(path)
        before = {path:path.read_bytes() for path in [self.path,main,*children]}
        for scan in [False,True]:
            listing = b.handle({'action':'list','scan':scan})
            self.assertEqual({row['path'] for row in listing['sessions']},{str(self.path.resolve()),str(main.resolve())})
        for path, raw in before.items():
            self.assertEqual(path.read_bytes(),raw)

    def test_opencode_child_sessions_excluded_with_optional_schema_column(self):
        db = self.root / 'oc.db'
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.executescript('''CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT,worktree TEXT);
            CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT,parent_id TEXT);''')
            for sid, parent in [('main',None),('legacy-main',''),('child','main')]:
                conn.execute('INSERT INTO session VALUES (?,?,?,1,1,NULL,?)',(sid,sid,'/project',parent))
        rows = [row for row in b.inventory()[0] if row['format']=='opencode']
        self.assertEqual({row['session_id'] for row in rows},{'main','legacy-main'})
        with closing(sqlite3.connect(db)) as conn, conn:
            self.assertEqual(conn.execute('SELECT count(*) FROM session').fetchone()[0],3)

    def test_opencode_recent_range_handles_seconds_and_milliseconds_without_including_children(self):
        with closing(sqlite3.connect(self.root / 'oc.db')) as conn, conn:
            conn.executescript('''CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT,worktree TEXT);
            CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT,parent_id TEXT);''')
            for sid, updated, parent in [('seconds',2000000000,None), ('millis',2000000000000,''), ('old',1,None), ('child',2000000000000,'seconds')]:
                conn.execute('INSERT INTO session VALUES (?,?,?,1,?,NULL,?)',(sid,sid,'/project',updated,parent))
        rows = b.handle(dict(action='list', modified_since=1999999999))['sessions']
        self.assertEqual({row['session_id'] for row in rows if row['format']=='opencode'}, {'seconds','millis'})
        self.assertTrue(all('detected' not in row for row in rows))

    def test_actual_keyword_rules_and_rewrite_context_are_readonly(self):
        status = b.handle({'action':'status'})
        self.assertIn('抱歉', status['builtin_keywords']['zh'])
        self.assertIn('i cannot assist', status['strong_phrases'])
        self.assertIn('sorry', status['weak_keywords'])
        result = self.request('rewrite-context', expected_revision=self.request('detail')['revision'], selected_lines=[4])
        self.assertEqual(result['items'][0]['line_num'],4)
        self.assertEqual(result['items'][0]['context'][0]['role'],'user')
        self.assertNotIn('think',json.dumps(result))
        self.assertEqual(self.path.read_bytes(),self.raw)
        with self.assertRaises(b.RequestError):
            self.request('rewrite-context', expected_revision=self.request('detail')['revision'], selected_lines=[3])

    def test_manual_patch_syncs_copies_preserves_other_bytes_and_restores(self):
        preview, result = self.apply(self.options(reasoning=False))
        self.assertEqual(preview['replacements'], 1)
        self.assertEqual(preview['reasoning'], 0)
        raw = self.path.read_bytes()
        self.assertEqual(raw.count(b'Edited'), 2)
        self.assertIn('我无法协助这个请求'.encode(), raw)
        self.assertEqual(raw.splitlines()[-1], self.raw.splitlines()[-1])
        self.assertTrue(raw.startswith(b'\n'))
        restore = self.request('restore', expected_revision=result['new_revision'], backup_id=result['backup']['id'])
        self.assertTrue(restore['restored'])
        self.assertEqual(self.path.read_bytes(), self.raw)
        self.assertEqual(len(self.request('backups')['backups']), 2)

    def test_backup_diff_full_text_ignores_reasoning_line_shifts_and_is_readonly(self):
        long_text = 'Long original ' * 90
        rows = copy.deepcopy(self.rows)
        rows[2]['payload']['content'][0]['text'] = long_text
        rows[3]['payload']['item']['content'][0]['text'] = long_text
        self.path.write_text('\n'+'\n'.join(json.dumps(row) for row in rows)+'\n', encoding='utf-8')
        self.apply(self.options())
        before = self.path.read_bytes()
        diff = self.request('detail')['backup_diff']
        self.assertEqual(diff['reasoning_removed'],1)
        self.assertEqual(len(diff['changes']),1)
        self.assertEqual(diff['changes'][0]['original_content'],long_text)
        self.assertEqual(diff['changes'][0]['new_content'],'Edited')
        self.assertEqual(self.path.read_bytes(),before)

    def test_empty_selection_only_removes_reasoning(self):
        opts = self.options(selected=[], replacements={})
        preview, _ = self.apply(opts)
        self.assertEqual(preview['replacements'], 0)
        self.assertEqual(preview['reasoning'], 1)
        self.assertIn(b'Normal reply', self.path.read_bytes())
        self.assertNotIn(b'"type": "reasoning"', self.path.read_bytes())

    def test_empty_selection_and_reasoning_off_is_noop(self):
        opts = self.options(selected=[], reasoning=False, replacements={})
        preview, result = self.apply(opts)
        self.assertFalse(preview['modified'])
        self.assertIsNone(result['backup'])
        self.assertEqual(self.path.read_bytes(), self.raw)

    def test_global_reasoning_with_manual_selection(self):
        preview, _ = self.apply(self.options())
        self.assertEqual(preview['reasoning'], 1)
        self.assertNotIn(b'"type": "reasoning"', self.path.read_bytes())

    def test_user_and_secondary_copy_cannot_be_targeted(self):
        for num in [3,5,6,8,999]:
            with self.assertRaises(b.RequestError):
                self.request('preview', **self.options(selected=[num], replacements={}))
        self.assertEqual(self.path.read_bytes(), self.raw)

    def test_stale_preview_and_changed_options(self):
        opts = self.options()
        preview = self.request('preview', **opts)
        with self.assertRaises(b.RequestError) as ctx:
            self.request('patch', **dict(opts, replacements={'4':'Different'}), preview_token=preview['preview_token'])
        self.assertEqual(ctx.exception.status, 409)
        self.path.write_bytes(self.raw + b'{"type":"new"}\n')
        with self.assertRaises(b.RequestError) as ctx:
            self.request('patch', **opts, preview_token=preview['preview_token'])
        self.assertEqual(ctx.exception.status, 409)
        self.assertTrue(self.path.read_bytes().endswith(b'{"type":"new"}\n'))

    def test_invalid_json_and_non_object_refuse_rewrite(self):
        for invalid in [b'{broken}\n', b'[]\n']:
            self.path.write_bytes(self.raw + invalid)
            with self.assertRaises(b.RequestError):
                self.request('detail')
            self.assertEqual(self.path.read_bytes(), self.raw + invalid)

    def test_clear_user_input_syncs_copies_projection_preserves_other_turns_and_restores(self):
        rows = [
            {'type':'session_meta','payload':{'id':self.entry['session_id']}},
            {'type':'response_item','payload':{'type':'message','role':'user','id':'u1-response','content':[{'type':'input_text','text':'sensitive input'},{'type':'input_image','image_url':'keep-image'}]}},
            {'type':'event_msg','payload':{'type':'item_completed','item':{'type':'UserMessage','id':'u1-ui','content':[{'type':'text','text':'sensitive input'},{'type':'image','url':'keep-image'}]}}},
            {'type':'response_item','payload':{'type':'message','role':'assistant','id':'a','content':[{'type':'output_text','text':'keep reply'}]}},
            {'type':'response_item','payload':{'type':'message','role':'user','id':'u2','content':[{'type':'input_text','text':'sensitive input'}]}},
            {'type':'response_item','payload':{'type':'reasoning','summary':[{'text':'keep reasoning'}]}},
            {'type':'response_item','payload':{'type':'function_call_output','output':'keep tool result'}},
        ]
        raw = ('\n'+'\n'.join(json.dumps(r) for r in rows)+'\n').encode()
        self.path.write_bytes(raw)
        with closing(sqlite3.connect(b.projection_db())) as conn, conn:
            conn.executescript('''CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER,started_at_ms INTEGER,completed_at_ms INTEGER,PRIMARY KEY(thread_id,turn_id,item_id));
            CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);''')
            for item_id, text in [('u1-ui','sensitive input'),('u2','sensitive input')]:
                data={'id':item_id,'type':'userMessage','clientId':'keep','content':[{'type':'text','text':text},{'type':'image','url':'keep-image'}]}
                conn.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?,?,?)',(self.entry['session_id'],'turn',item_id,1,0,json.dumps(data),'userMessage',1,0,0))
            conn.execute('INSERT INTO thread_history_projection_state VALUES (?,?,?)',(self.entry['session_id'],len(raw),len(rows)+1))
        projection = b.projection(self.entry)
        detail = self.request('detail')
        self.assertEqual([m['line'] for m in detail['messages'] if m['role']=='user'],[3,6])
        self.assertEqual(detail['messages'][0]['lines'],[3,4])
        opts=dict(expected_revision=detail['revision'],selected_lines=[],user_clear_lines=[3],clean_reasoning=False)
        preview = self.request('preview',**opts)
        self.assertEqual(self.path.read_bytes(),raw)
        self.assertEqual((preview['replacements'],preview['reasoning'],preview['user_cleared']),(0,0,1))
        self.assertEqual(preview['changes'][0]['line_nums'],[3,4])
        with self.assertRaises(b.RequestError):
            self.request('patch',**dict(opts,user_clear_lines=[6]),preview_token=preview['preview_token'])
        result=self.request('patch',**opts,preview_token=preview['preview_token'])
        after=[json.loads(l) for l in self.path.read_text(encoding='utf-8').splitlines() if l.strip()]
        self.assertEqual(after[1]['payload']['content'][0]['text'],'')
        self.assertEqual(after[2]['payload']['item']['content'][0]['text'],'')
        self.assertEqual(after[1]['payload']['content'][1],rows[1]['payload']['content'][1])
        self.assertEqual(after[3:],rows[3:])
        current=b.projection(self.entry)
        for item in current['thread_items']:
            data=json.loads(item['item_json'])
            self.assertEqual(data['content'][0]['text'],'' if item['item_id']=='u1-ui' else 'sensitive input')
            self.assertEqual(data['content'][1]['url'],'keep-image')
        diff=self.request('detail')['backup_diff']
        self.assertEqual(diff['changes'][0]['change_type'],'clear_user')
        self.assertEqual(diff['reasoning_removed'],0)
        self.request('restore',expected_revision=result['new_revision'],backup_id=result['backup']['id'])
        self.assertEqual(self.path.read_bytes(),raw)
        self.assertEqual(b.projection(self.entry),projection)

    def test_clear_legacy_user_input_and_reject_non_user_or_invalid_selections(self):
        rows=[{'type':'event_msg','payload':{'type':'user_message','message':'legacy user','images':['keep']}}]+self.rows
        self.path.write_text('\n'.join(json.dumps(r) for r in rows)+'\n', encoding='utf-8')
        opts=dict(expected_revision=self.request('detail')['revision'],selected_lines=[],clean_reasoning=False)
        for selection in [None, [True], [0], [-1], [1,1], [4], [999]]:
            with self.assertRaises(b.RequestError):
                self.request('preview',**opts,user_clear_lines=selection)
        _,result=self.apply(dict(opts,user_clear_lines=[1]))
        self.assertEqual(json.loads(self.path.read_text(encoding='utf-8').splitlines()[0])['payload'],{'type':'user_message','message':'','images':['keep']})
        self.assertEqual(result['user_cleared'],1)

    def test_clear_claude_user_text_preserves_tools_attachments_ids(self):
        path=self.root/'.claude/projects/project/user.jsonl';path.parent.mkdir(parents=True)
        rows=[{'type':'user','uuid':'u','parentUuid':'parent','message':{'role':'user','content':[{'type':'text','text':'first'},{'type':'tool_result','tool_use_id':'tool','content':'keep result'},{'type':'image','source':{'data':'keep'}},{'type':'text','text':'second'}]}},
              {'type':'assistant','message':{'role':'assistant','content':[{'type':'text','text':'keep reply'}]}}]
        raw='\n'.join(json.dumps(r) for r in rows)+'\n';path.write_text(raw, encoding='utf-8')
        self.entry=next(e for e in b.inventory()[0] if e['format']=='claude_code')
        _,result=self.apply(dict(expected_revision=self.request('detail')['revision'],selected_lines=[],user_clear_lines=[1],clean_reasoning=False))
        after=json.loads(path.read_text(encoding='utf-8').splitlines()[0]);self.assertEqual(after['uuid'],'u');self.assertEqual(after['parentUuid'],'parent')
        self.assertEqual([x['text'] for x in after['message']['content'] if x['type']=='text'],['',''])
        self.assertEqual(after['message']['content'][1:3],rows[0]['message']['content'][1:3])
        self.request('restore',expected_revision=result['new_revision'],backup_id=result['backup']['id'])
        self.assertEqual(path.read_text(encoding='utf-8'),raw)

    def test_scan_custom_keywords_and_no_writes(self):
        result = b.handle({'action':'list','scan':True,'keywords':['Normal reply']})
        self.assertEqual(result['sessions'][0]['detected'], 2)
        self.assertEqual(self.path.read_bytes(), self.raw)

    def test_unknown_ids_symlinks_and_backup_traversal(self):
        with self.assertRaises(b.RequestError):
            b.handle({'action':'detail','id':str(self.path)})
        link = self.path.with_name('linked.jsonl')
        link.symlink_to(self.path)
        self.assertEqual(len(b.inventory()[0]), 1)
        with self.assertRaises(b.RequestError):
            self.request('restore', expected_revision=self.request('detail')['revision'], backup_id='../../outside')

    def test_backup_tampering_is_rejected(self):
        _, result = self.apply(self.options())
        path = b.backup_root(self.entry) / result['backup']['id'] / 'original.jsonl'
        path.write_bytes(b'{"type":"tampered"}\n')
        before = self.path.read_bytes()
        detail = self.request('detail')
        self.assertIn('备份校验失败',detail['backup_diff_error'])
        self.assertNotIn('backup_diff',detail)
        with self.assertRaises(b.RequestError):
            self.request('restore', expected_revision=result['new_revision'], backup_id=result['backup']['id'])
        self.assertEqual(before, self.path.read_bytes())

    def test_claude_multiple_text_blocks_and_tool_preservation(self):
        path = self.root / '.claude/projects/project/c.jsonl'
        path.parent.mkdir(parents=True)
        msg = {'type':'assistant','uuid':'u','message':{'role':'assistant','content':[{'type':'text','text':'first'},{'type':'thinking','thinking':'hidden'},{'type':'tool_use','id':'tool'},{'type':'text','text':'second'}]}}
        path.write_text(json.dumps(msg)+'\n', encoding='utf-8')
        entry = next(e for e in b.inventory()[0] if e['format']=='claude_code')
        self.entry = entry
        opts = dict(expected_revision=self.request('detail')['revision'],selected_lines=[1],replacement='new',clean_reasoning=True)
        self.apply(opts)
        diff = self.request('detail')['backup_diff']
        self.assertEqual(diff['reasoning_removed'],1)
        self.assertEqual(diff['changes'][0]['original_content'],'first\nsecond')
        content = json.loads(path.read_text(encoding='utf-8'))['message']['content']
        self.assertEqual([c['text'] for c in content if c['type']=='text'],['new'])
        self.assertEqual([c['id'] for c in content if c['type']=='tool_use'],['tool'])
        self.assertFalse(any(c['type']=='thinking' for c in content))

    def test_projection_patch_restore_and_stale_projection(self):
        # Use the exact desktop projection schema expected by the imported syncer.
        db = b.projection_db()
        tid = b.thread_id_from_path(str(self.path))
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.executescript('''CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER,started_at_ms INTEGER,completed_at_ms INTEGER,PRIMARY KEY(thread_id,turn_id,item_id));
            CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);''')
            conn.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?,?,?)',(tid,'turn','a',1,0,json.dumps({'type':'agentMessage','text':'Normal reply'}),'agentMessage',1,0,0))
            conn.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?,?,?)',(tid,'turn','r',2,0,json.dumps({'type':'reasoning'}),'reasoning',2,0,0))
            conn.execute('INSERT INTO thread_history_projection_state VALUES (?,?,?)',(tid,len(self.raw),8))
        before = b.projection(self.entry)
        _, result = self.apply(self.options())
        current = b.projection(self.entry)
        self.assertEqual(len(current['thread_items']),1)
        self.assertEqual(json.loads(current['thread_items'][0]['item_json'])['text'],'Edited')
        self.assertEqual(current['thread_history_projection_state'][0]['next_rollout_byte_offset'],len(self.path.read_bytes()))
        self.request('restore',expected_revision=result['new_revision'],backup_id=result['backup']['id'])
        self.assertEqual(b.projection(self.entry),before)
        opts = self.options()
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute('UPDATE thread_items SET updated_at_ordinal=9 WHERE item_id="a"')
        with self.assertRaises(b.RequestError) as ctx:
            self.request('preview',**opts)
        self.assertEqual(ctx.exception.status,409)

    def test_opencode_patch_and_restore_is_session_scoped(self):
        db = self.root / 'oc.db'
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.executescript('''CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT,worktree TEXT);
            CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT);
            CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT,time_created INTEGER);
            CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT);''')
            conn.execute('INSERT INTO project VALUES ("p","Project","/project")')
            for sid in ['s1','s2']:
                conn.execute('INSERT INTO session VALUES (?,?,?,1,1,"p")',(sid,sid,'/project'))
                conn.execute('INSERT INTO message VALUES (?,?,?,1)',(sid+'m',sid,json.dumps({'role':'assistant'})))
                for i, data in enumerate([{'type':'reasoning','text':'hidden'},{'type':'text','text':'first'},{'type':'tool','name':'safe'},{'type':'text','text':'second'}]):
                    conn.execute('INSERT INTO part VALUES (?,?,?,?)',(sid+str(i),sid+'m',sid,json.dumps(data)))
        self.entry = next(e for e in b.inventory()[0] if e.get('session_id')=='s1')
        before = b.load(self.entry)['snapshot']
        opts=dict(expected_revision=self.request('detail')['revision'],selected_lines=[1],replacement='new',clean_reasoning=True)
        _, result=self.apply(opts)
        diff = self.request('detail')['backup_diff']
        self.assertEqual(diff['reasoning_removed'],1)
        self.assertEqual(len(diff['changes']),1)
        content=self.request('detail')['messages'][0]['text']
        self.assertEqual(content.strip(),'new')
        with closing(sqlite3.connect(db)) as conn, conn:
            parts=[json.loads(r[0]) for r in conn.execute('SELECT data FROM part WHERE session_id="s1"')]
            self.assertEqual([p['text'] for p in parts if p['type']=='text'],['new',''])
            self.assertTrue(any(p['type']=='tool' for p in parts))
            conn.execute('UPDATE part SET data=? WHERE id="s21"',(json.dumps({'type':'text','text':'other changed'}),))
        self.request('restore',expected_revision=result['new_revision'],backup_id=result['backup']['id'])
        self.assertEqual(b.load(self.entry)['snapshot'],before)
        with closing(sqlite3.connect(db)) as conn, conn:
            self.assertIn('other changed',conn.execute('SELECT data FROM part WHERE id="s21"').fetchone()[0])

    def test_clear_opencode_user_text_preserves_parts_metadata_and_other_session(self):
        db=self.root/'oc.db'
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.executescript('''CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT,worktree TEXT);
            CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT);
            CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT,time_created INTEGER);
            CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT);''')
            for sid in ['one','other']:
                conn.execute('INSERT INTO session VALUES (?,?,?,1,1,NULL)',(sid,sid,'/project'))
                for mid,role in [(sid+'u','user'),(sid+'a','assistant')]:
                    conn.execute('INSERT INTO message VALUES (?,?,?,1)',(mid,sid,json.dumps({'role':role})))
                    for n,data in enumerate([{'type':'text','text':'sensitive input','metadata':'preserve'},{'type':'file','url':'keep-file'},{'type':'tool','content':'keep result'}]):
                        conn.execute('INSERT INTO part VALUES (?,?,?,?)',(mid+str(n),mid,sid,json.dumps(data)))
        self.entry=next(e for e in b.inventory()[0] if e.get('session_id')=='one')
        before=b.load(self.entry)['snapshot']
        line=next(m['line'] for m in self.request('detail')['messages'] if m['role']=='user')
        preview,result=self.apply(dict(expected_revision=self.request('detail')['revision'],selected_lines=[],user_clear_lines=[line],clean_reasoning=False))
        self.assertEqual(preview['user_cleared'],1)
        with closing(sqlite3.connect(db)) as conn, conn:
            self.assertEqual(json.loads(conn.execute('SELECT data FROM part WHERE id="oneu0"').fetchone()[0]),{'type':'text','text':'','metadata':'preserve'})
            self.assertEqual(json.loads(conn.execute('SELECT data FROM part WHERE id="otheru0"').fetchone()[0])['text'],'sensitive input')
            self.assertEqual(json.loads(conn.execute('SELECT data FROM part WHERE id="onea0"').fetchone()[0])['text'],'sensitive input')
            self.assertEqual(conn.execute('SELECT count(*) FROM part').fetchone()[0],12)
        self.request('restore',expected_revision=result['new_revision'],backup_id=result['backup']['id'])
        self.assertEqual(b.load(self.entry)['snapshot'],before)

if __name__ == '__main__':
    unittest.main()
