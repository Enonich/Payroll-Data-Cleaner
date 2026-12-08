"""
SQLite persistence for templates and cleaning jobs.
"""
import json
import math
import sqlite3
from pathlib import Path
from threading import Lock
from typing import Any, Dict, List, Optional

from app.config import BASE_DIR


class DBService:
    """Simple SQLite wrapper for template and job persistence."""

    _db_path = BASE_DIR / "app_data.db"
    _init_lock = Lock()
    _initialized = False

    @classmethod
    def _connect(cls) -> sqlite3.Connection:
        conn = sqlite3.connect(str(cls._db_path))
        conn.row_factory = sqlite3.Row
        return conn

    @classmethod
    def initialize(cls) -> None:
        with cls._init_lock:
            if cls._initialized:
                return
            conn = cls._connect()
            try:
                cur = conn.cursor()
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS templates (
                        id TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        target_system TEXT NOT NULL,
                        import_type TEXT NOT NULL,
                        definition_json TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS jobs (
                        id TEXT PRIMARY KEY,
                        template_id TEXT NOT NULL,
                        source_file_id TEXT NOT NULL,
                        source_filename TEXT NOT NULL,
                        status TEXT NOT NULL,
                        output_format TEXT NOT NULL,
                        working_path TEXT,
                        output_path TEXT,
                        issues_json TEXT NOT NULL,
                        accepted_issue_ids_json TEXT NOT NULL,
                        error_message TEXT,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        FOREIGN KEY(template_id) REFERENCES templates(id)
                    )
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS reconciliation_runs (
                        id TEXT PRIMARY KEY,
                        source_file1_id TEXT NOT NULL,
                        source_file2_id TEXT NOT NULL,
                        file1_label TEXT NOT NULL,
                        file2_label TEXT NOT NULL,
                        summary_json TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS reconciliation_issues (
                        id TEXT PRIMARY KEY,
                        run_id TEXT NOT NULL,
                        issue_type TEXT NOT NULL,
                        status TEXT NOT NULL,
                        employee_id TEXT,
                        employee_name TEXT,
                        field TEXT,
                        old_value TEXT,
                        new_value TEXT,
                        difference REAL,
                        confidence REAL NOT NULL,
                        suggested_action TEXT NOT NULL,
                        explanation TEXT NOT NULL,
                        source_json TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        FOREIGN KEY(run_id) REFERENCES reconciliation_runs(id)
                    )
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS reconciliation_audit (
                        id TEXT PRIMARY KEY,
                        run_id TEXT NOT NULL,
                        issue_id TEXT,
                        action TEXT NOT NULL,
                        actor TEXT NOT NULL,
                        note TEXT,
                        before_status TEXT,
                        after_status TEXT,
                        created_at TEXT NOT NULL,
                        FOREIGN KEY(run_id) REFERENCES reconciliation_runs(id),
                        FOREIGN KEY(issue_id) REFERENCES reconciliation_issues(id)
                    )
                    """
                )
                # Review decisions live on the issue so they can be carried into later runs
                # and shown next to it. Added with ALTER so existing databases keep working.
                issue_columns = {row[1] for row in cur.execute("PRAGMA table_info(reconciliation_issues)")}
                for column in ("decision_note", "decided_by", "decided_at"):
                    if column not in issue_columns:
                        cur.execute(f"ALTER TABLE reconciliation_issues ADD COLUMN {column} TEXT")
                cur.execute("CREATE INDEX IF NOT EXISTS idx_recon_issues_run ON reconciliation_issues(run_id)")
                cur.execute("CREATE INDEX IF NOT EXISTS idx_recon_audit_run ON reconciliation_audit(run_id, created_at)")
                conn.commit()
                cls._initialized = True
            finally:
                conn.close()

    @classmethod
    def fetch_all(cls, query: str, params: tuple = ()) -> List[Dict[str, Any]]:
        cls.initialize()
        conn = cls._connect()
        try:
            cur = conn.cursor()
            cur.execute(query, params)
            return [dict(row) for row in cur.fetchall()]
        finally:
            conn.close()

    @classmethod
    def fetch_one(cls, query: str, params: tuple = ()) -> Optional[Dict[str, Any]]:
        cls.initialize()
        conn = cls._connect()
        try:
            cur = conn.cursor()
            cur.execute(query, params)
            row = cur.fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    @classmethod
    def execute(cls, query: str, params: tuple = ()) -> None:
        cls.initialize()
        conn = cls._connect()
        try:
            cur = conn.cursor()
            cur.execute(query, params)
            conn.commit()
        finally:
            conn.close()

    @classmethod
    def execute_many(cls, query: str, rows: List[tuple]) -> None:
        """Run one statement for many parameter rows in a single transaction."""
        if not rows:
            return
        cls.initialize()
        conn = cls._connect()
        try:
            conn.executemany(query, rows)
            conn.commit()
        finally:
            conn.close()

    @staticmethod
    def sanitize_for_json(obj: Any) -> Any:
        if obj is None:
            return None
        if isinstance(obj, float):
            return None if (math.isnan(obj) or math.isinf(obj)) else obj
        if hasattr(obj, "item") and callable(getattr(obj, "item")):
            try:
                val = obj.item()
                if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
                    return None
                return val
            except (TypeError, ValueError):
                pass
        if isinstance(obj, dict):
            return {str(k): DBService.sanitize_for_json(v) for k, v in obj.items()}
        if isinstance(obj, (list, tuple)):
            return [DBService.sanitize_for_json(v) for v in obj]
        try:
            import pandas as pd
            if pd.isna(obj):
                return None
        except Exception:
            pass
        return obj

    @staticmethod
    def dumps_json(value: Any) -> str:
        cleaned = DBService.sanitize_for_json(value)
        return json.dumps(cleaned, ensure_ascii=True)

    @staticmethod
    def loads_json(value: str, fallback: Any) -> Any:
        if not value:
            return fallback
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return fallback
