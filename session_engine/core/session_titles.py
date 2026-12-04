"""只读提取会话名称；名称缺失时使用首条用户请求。"""
from __future__ import annotations

import json
import logging
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Dict, Optional

from .formats import SessionFormat

logger = logging.getLogger(__name__)


def normalize_title(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def load_codex_titles(session_dir: str) -> Dict[str, str]:
    """每次扫描只加载一次索引，使用完整 thread id，避免短 ID 冲突。"""
    home = Path(session_dir).parent
    titles = {}
    databases = sorted(
        (p for p in home.glob("state_*.sqlite") if p.stem[6:].isdigit()),
        key=lambda p: int(p.stem[6:]), reverse=True,
    )
    for database in databases:
        try:
            with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)) as conn:
                columns = {row[1] for row in conn.execute("PRAGMA table_info(threads)")}
                if not {"id", "title"}.issubset(columns):
                    continue
                name_column = "name" if "name" in columns else "NULL"
                for thread_id, title, name in conn.execute("SELECT id, title, " + name_column + " FROM threads"):
                    value = normalize_title(name) or normalize_title(title)
                    if value:
                        titles[thread_id] = value
            break
        except (OSError, sqlite3.Error):
            logger.debug("读取会话名称数据库失败: %s", database, exc_info=True)

    # 索引为追加写入，最后一条有效记录包含当前名称。
    try:
        with (home / "session_index.jsonl").open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if not isinstance(row, dict):
                    continue
                title = normalize_title(row.get("thread_name"))
                if isinstance(row.get("id"), str) and title:
                    titles[row["id"]] = title
    except (OSError, UnicodeError):
        logger.debug("读取会话名称索引失败: %s", home, exc_info=True)
    return titles


def load_claude_titles(project_dir: str) -> Dict[str, str]:
    try:
        data = json.loads((Path(project_dir) / "sessions-index.json").read_text(encoding="utf-8"))
        entries = data.get("entries", []) if isinstance(data, dict) else []
        titles = {}
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get("sessionId"), str):
                continue
            title = normalize_title(entry.get("customTitle")) or normalize_title(entry.get("summary"))
            if title:
                titles[entry["sessionId"]] = title
        return titles
    except (OSError, ValueError, TypeError):
        return {}


def _user_title(content: object) -> str:
    if isinstance(content, list):
        content = "\n".join(
            block.get("text", "") for block in content
            if isinstance(block, dict) and block.get("type") in ("text", "input_text")
            and isinstance(block.get("text"), str)
        )
    title = normalize_title(content)
    # 初始化指令和环境信息也是 user 消息，但并非会话主题。
    if title.startswith((
        "# AGENTS.md", "<environment_context>", "<user_instructions>",
        "<permissions instructions>", "<turn_aborted>", "<system-reminder>",
        "<local-command-", "<command-name>",
    )):
        return ""
    return title[:200]


def read_session_title(file_path: str, session_format: SessionFormat, fallback_user: bool = True) -> Optional[str]:
    """流式读取名称，忽略工具结果和损坏记录，不修改会话。"""
    custom_title = summary = first_request = ""
    try:
        with open(file_path, encoding="utf-8") as stream:
            for index, line in enumerate(stream):
                # Codex names live in the header/index; avoid parsing tool history.
                if session_format == SessionFormat.CODEX and not fallback_user and index >= 64:
                    break
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                kind = row.get("type")
                if session_format == SessionFormat.CODEX:
                    payload = row.get("payload")
                    if not isinstance(payload, dict):
                        payload = {}
                    if kind == "session_meta":
                        title = normalize_title(payload.get("title"))
                        if title:
                            return title
                        if not fallback_user:
                            return None
                    if kind == "response_item" and payload.get("role") == "user":
                        first_request = _user_title(payload.get("content"))
                    elif kind == "event_msg" and payload.get("type") == "user_message":
                        first_request = _user_title(payload.get("message"))
                    elif kind == "user_message":
                        first_request = _user_title(row.get("content"))
                    if first_request and fallback_user:
                        return first_request
                else:
                    if kind == "custom-title":
                        custom_title = normalize_title(row.get("customTitle")) or custom_title
                    elif kind == "summary":
                        summary = normalize_title(row.get("summary")) or summary
                    elif kind == "user" and not first_request and not row.get("isMeta"):
                        message = row.get("message")
                        if isinstance(message, dict):
                            first_request = _user_title(message.get("content"))
    except (OSError, UnicodeError):
        logger.debug("读取会话名称失败: %s", file_path, exc_info=True)
    return custom_title or summary or (first_request if fallback_user else None) or None
