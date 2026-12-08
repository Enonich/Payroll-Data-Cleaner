"""
Persistent payroll reconciliation runs, issue review, audit, and HR exports.
"""
from __future__ import annotations

import math
import re
import uuid
from collections import Counter
from datetime import datetime
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

from app.services.db_service import DBService
from app.services.file_service import FileService
from app.services.payroll_components import (
    MONEY_TOLERANCE, compare_groups, definitions_lookup, issue_type_for_field, trace_breakdown,
)


VALID_ISSUE_STATUSES = {"open", "approved", "rejected", "ignored"}
VALID_ACTIONS = {"approve", "reject", "ignore", "reopen"}
ACTION_STATUS = {"approve": "approved", "reject": "rejected", "ignore": "ignored", "reopen": "open"}
RECENT_AUDIT_LIMIT = 50
DEFAULT_ACTOR = "Payroll Officer"
MAX_ACTOR_LENGTH = 80
MAX_NOTE_LENGTH = 1000
ISSUE_TYPE_GROUP = {
    "allowance_change": "allowances",
    "statutory_deduction_change": "deductions",
    "non_statutory_deduction_change": "deductions",
    "deduction_change": "deductions",
}
FIELD_ISSUE_TYPES = {
    "field_mismatch", "rank_change", "branch_change", "basic_salary_change", "annual_salary_change",
    "take_home_change", "statutory_deduction_change", "non_statutory_deduction_change",
    "deduction_change", "allowance_change", "salary_change",
}


class ReconciliationService:
    """Create and manage reviewable reconciliation issues from comparison output."""

    @staticmethod
    def _now() -> str:
        return datetime.utcnow().isoformat()

    @staticmethod
    def _string_value(value: Any) -> Optional[str]:
        if value is None or (isinstance(value, float) and pd.isna(value)):
            return None
        return str(value)

    @classmethod
    def _json_safe_value(cls, value: Any) -> Any:
        if value is None:
            return None
        if isinstance(value, float):
            return None if (math.isnan(value) or math.isinf(value)) else value
        if isinstance(value, np.generic):
            val = value.item()
            if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
                return None
            return val
        if isinstance(value, pd.Timestamp):
            return value.isoformat()
        if hasattr(value, "isoformat"):
            try:
                return value.isoformat()
            except (TypeError, ValueError):
                pass
        if isinstance(value, dict):
            return {str(k): cls._json_safe_value(v) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [cls._json_safe_value(v) for v in value]
        try:
            if pd.isna(value):
                return None
        except Exception:
            pass
        return value

    @classmethod
    def _json_safe_row(cls, row: Dict[str, Any]) -> Dict[str, Any]:
        return {str(k): cls._json_safe_value(v) for k, v in row.items()}

    @staticmethod
    def _find_id_column(df: Optional[pd.DataFrame]) -> Optional[str]:
        if df is None or len(df.columns) == 0:
            return None

        preferred = [
            "staff_id", "staff id", "staffid",
            "employee_id", "employee id", "emp_id", "emp id", "id",
        ]
        normalized = {str(col).strip().lower().replace("_", " "): col for col in df.columns}

        for candidate in preferred:
            if candidate in normalized:
                return normalized[candidate]

        for col in df.columns:
            name = str(col).strip().lower().replace("_", " ")
            if "id" in name:
                return col
        return None

    @staticmethod
    def _parse_run(row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "source_file1_id": row["source_file1_id"],
            "source_file2_id": row["source_file2_id"],
            "file1_label": row["file1_label"],
            "file2_label": row["file2_label"],
            "summary": DBService.loads_json(row.get("summary_json", "{}"), {}),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _parse_issue(row: Dict[str, Any]) -> Dict[str, Any]:
        source = DBService.loads_json(row.get("source_json", "{}"), {})
        issue_type = row["issue_type"]
        # Field differences are re-labelled with the current rules when read, so runs saved
        # before a classification fix still filter correctly. Name links, presence and
        # identity issues keep their stored type.
        if issue_type in FIELD_ISSUE_TYPES and source.get("field") and source.get("matching_method") not in ("unique_name_match", "fuzzy_name_match"):
            issue_type = issue_type_for_field(source.get("field"), source.get("category"))
        return {
            "id": row["id"],
            "run_id": row["run_id"],
            "issue_type": issue_type,
            "status": row["status"],
            "employee_id": row.get("employee_id"),
            "employee_name": row.get("employee_name"),
            "field": row.get("field"),
            "old_value": row.get("old_value"),
            "new_value": row.get("new_value"),
            "difference": row.get("difference"),
            "confidence": row["confidence"],
            "suggested_action": row["suggested_action"],
            "explanation": row["explanation"],
            "source": source,
            "decision_note": row.get("decision_note"),
            "decided_by": row.get("decided_by"),
            "decided_at": row.get("decided_at"),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _issue_fingerprint(issue: Dict[str, Any]) -> tuple:
        """Identity of a finding across runs: same employee, same field, same values. A decision
        only carries over when all of these are unchanged, so a value that changed since the
        decision is reviewed again. The issue type is left out on purpose: it is derived from
        the field, and a better classification must not drop earlier decisions."""
        def norm(value: Any) -> str:
            return re.sub(r"\s+", " ", str(value if value is not None else "")).strip().lower()

        return (
            norm(issue.get("employee_id")),
            norm(issue.get("field")),
            norm(issue.get("old_value")),
            norm(issue.get("new_value")),
        )

    @classmethod
    def _earlier_decisions(
        cls,
        file1_id: str,
        file2_id: str,
        file1_label: str,
        file2_label: str,
    ) -> Dict[tuple, Dict[str, Any]]:
        """Latest decision per finding from earlier runs on the same pair of files.

        The same pair means the same uploaded files, or files with the same labels (a
        re-upload of the same export). The newest state wins, so an issue reopened in a
        later run is not brought back as approved from an older one."""
        rows = DBService.fetch_all(
            """
            SELECT i.issue_type, i.employee_id, i.field, i.old_value, i.new_value, i.status,
                   i.decision_note, i.decided_by, i.decided_at, i.updated_at, r.created_at AS run_created_at
            FROM reconciliation_issues i
            JOIN reconciliation_runs r ON r.id = i.run_id
            WHERE (r.source_file1_id = ? AND r.source_file2_id = ?)
               OR (r.file1_label = ? AND r.file2_label = ?)
            ORDER BY COALESCE(i.decided_at, i.updated_at), i.updated_at
            """,
            (file1_id, file2_id, file1_label, file2_label),
        )
        latest: Dict[tuple, Dict[str, Any]] = {}
        for row in rows:
            latest[cls._issue_fingerprint(row)] = row
        return {key: row for key, row in latest.items() if row["status"] in VALID_ISSUE_STATUSES - {"open"}}

    @classmethod
    def _classify_field_issue(cls, row: Dict[str, Any], employee_fields: Dict[str, set], file1_label: str = "File 1", file2_label: str = "File 2") -> Dict[str, Any]:
        field = str(row.get("field") or "").strip()
        employee_id = cls._string_value(row.get("employee_id"))
        difference = row.get("difference")
        try:
            numeric_difference = float(difference) if difference is not None else None
        except (TypeError, ValueError):
            numeric_difference = None
        changed_by = f"{field} changed by {numeric_difference:,.2f}." if numeric_difference is not None else None
        rank_hint = (
            f" Possible reason: rank or grade changed in {file1_label}/{file2_label}."
            if employee_fields.get(employee_id or "", set()).intersection({"rank_change", "grade_change"})
            else ""
        )

        if row.get("matching_method") in ("unique_name_match", "fuzzy_name_match") and field == "Employee ID":
            if row.get("matching_method") == "fuzzy_name_match":
                return {
                    "issue_type": "field_mismatch",
                    "suggested_action": "Confirm these are the same employee, then correct the ID and name spelling",
                    "explanation": (
                        f"Records were linked by a similar name ({row.get('name_match_score')}% match: "
                        f"{row.get('name_match_reason')}): '{row.get('file1_name')}' in {file1_label} and "
                        f"'{row.get('file2_name')}' in {file2_label}, with different IDs."
                    ),
                    "difference": numeric_difference,
                }
            return {
                "issue_type": "field_mismatch",
                "suggested_action": "Confirm the employee ID update before approving payroll changes",
                "explanation": (
                    "Records were linked by a unique normalized employee name, despite a different "
                    f"ID in {file1_label} and {file2_label}."
                ),
                "difference": numeric_difference,
            }

        issue_type = issue_type_for_field(field, row.get("category"))
        changed_values = f"from {row.get('file1_value')} (in {file1_label}) to {row.get('file2_value')} (in {file2_label})."
        text = {
            "rank_change": (f"Approve {file1_label} rank update if promotion/grade change is valid", f"Rank changed {changed_values}"),
            "branch_change": (f"Approve {file1_label} branch update if transfer is valid", f"Branch changed {changed_values}"),
            "basic_salary_change": (f"Approve {file1_label} basic salary update if authorized", (changed_by or "") + rank_hint),
            "annual_salary_change": (f"Approve {file1_label} annual salary update if authorized", changed_by),
            "take_home_change": (f"Review take home pay change in {file2_label}", changed_by),
            "statutory_deduction_change": (f"Review statutory deduction change in {file2_label}", changed_by),
            "non_statutory_deduction_change": (f"Review non-statutory deduction change in {file2_label}", changed_by),
            "deduction_change": (f"Review deduction change in {file2_label}", changed_by),
            "allowance_change": (f"Review allowance change in {file2_label}", changed_by),
            "salary_change": (f"Approve {file1_label} salary update if authorized", (changed_by or "") + rank_hint),
        }.get(issue_type)
        suggested_action, explanation = text if text else (None, None)
        return {
            "issue_type": issue_type,
            "suggested_action": suggested_action or f"Review field change between {file1_label} and {file2_label}",
            "explanation": (explanation or "").strip() or f"{field or 'Field'} differs between {file1_label} and {file2_label}.",
            "difference": numeric_difference,
        }

    @classmethod
    def _issue_rows_from_result(
        cls,
        result: Dict[str, Any],
        file1_label: str = "File 1",
        file2_label: str = "File 2",
        include_presence_issues: bool = True,
    ) -> List[Dict[str, Any]]:
        mismatch_rows = result["mismatches_df"].to_dict("records") if len(result["mismatches_df"]) else []
        employee_fields: Dict[str, set] = {}
        for row in mismatch_rows:
            employee_id = cls._string_value(row.get("employee_id")) or ""
            field = str(row.get("field") or "").lower()
            if any(token in field for token in ["rank", "grade", "level"]):
                employee_fields.setdefault(employee_id, set()).add("rank_change")
            if "grade" in field:
                employee_fields.setdefault(employee_id, set()).add("grade_change")

        issues: List[Dict[str, Any]] = []
        for row in mismatch_rows:
            classified = cls._classify_field_issue(row, employee_fields, file1_label, file2_label)
            employee_name = row.get("file2_name") or row.get("file1_name")
            confidence = 1.0
            explanation = classified["explanation"]
            if row.get("matching_method") == "fuzzy_name_match":
                # The difference is only as reliable as the name link behind it.
                confidence = round(float(row.get("name_match_score") or 0) / 100, 2)
                if row.get("field") != "Employee ID":
                    explanation += (
                        f" (Employee linked by a similar name, {row.get('name_match_score')}% match.)"
                    )
            issues.append({
                "issue_type": classified["issue_type"],
                "employee_id": cls._string_value(row.get("employee_id")),
                "employee_name": cls._string_value(employee_name),
                "field": cls._string_value(row.get("field")),
                "old_value": cls._string_value(row.get("file1_value")),
                "new_value": cls._string_value(row.get("file2_value")),
                "difference": classified["difference"],
                "confidence": confidence,
                "suggested_action": classified["suggested_action"],
                "explanation": explanation,
                "source": cls._json_safe_row(row),
            })

        for suggestion in result.get("name_match_suggestions") or []:
            issues.append({
                "issue_type": "possible_name_match",
                "employee_id": cls._string_value(suggestion.get("file2_id")) or cls._string_value(suggestion.get("file1_id")),
                "employee_name": cls._string_value(suggestion.get("file2_name")),
                "field": "Employee Identity",
                "old_value": f"{suggestion.get('file1_id')} - {suggestion.get('file1_name')}",
                "new_value": f"{suggestion.get('file2_id')} - {suggestion.get('file2_name')}",
                "difference": None,
                "confidence": round(float(suggestion.get("score") or 0) / 100, 2),
                "suggested_action": (
                    "Check whether these are the same employee; if so, correct the ID and name so they match"
                ),
                "explanation": (
                    f"'{suggestion.get('file1_name')}' in {file1_label} and '{suggestion.get('file2_name')}' "
                    f"in {file2_label} have similar names ({suggestion.get('score')}% match: "
                    f"{suggestion.get('reason')}) but different IDs. Not linked automatically because "
                    f"{suggestion.get('not_linked_because')}."
                ),
                "source": cls._json_safe_row(suggestion),
            })

        if include_presence_issues:
            for row in result["only_in_file1_df"].to_dict("records") if len(result["only_in_file1_df"]) else []:
                employee_id = cls._string_value(next((row.get(k) for k in row.keys() if "id" in str(k).lower()), None))
                employee_name = cls._string_value(next((row.get(k) for k in row.keys() if "name" in str(k).lower()), None))
                issues.append({
                    "issue_type": "potential_resignation",
                    "employee_id": employee_id,
                    "employee_name": employee_name,
                    "field": "Employee Status",
                    "old_value": f"Present in {file1_label}",
                    "new_value": f"Missing from {file2_label}",
                    "difference": None,
                    "confidence": 0.9,
                    "suggested_action": f"Generate {file1_label} offboarding/resignation review",
                    "explanation": f"Employee appears in {file1_label} but is missing from {file2_label}.",
                    "source": cls._json_safe_row(row),
                })

            for row in result["only_in_file2_df"].to_dict("records") if len(result["only_in_file2_df"]) else []:
                employee_id = cls._string_value(next((row.get(k) for k in row.keys() if "id" in str(k).lower()), None))
                employee_name = cls._string_value(next((row.get(k) for k in row.keys() if "name" in str(k).lower()), None))
                issues.append({
                    "issue_type": "potential_new_hire",
                    "employee_id": employee_id,
                    "employee_name": employee_name,
                    "field": "Employee Status",
                    "old_value": f"Missing from {file1_label}",
                    "new_value": f"Present in {file2_label}",
                    "difference": None,
                    "confidence": 0.9,
                    "suggested_action": f"Generate {file2_label} onboarding/import review",
                    "explanation": f"Employee appears in {file2_label} but is missing from {file1_label}.",
                    "source": cls._json_safe_row(row),
                })

        return issues

    @classmethod
    def create_run_from_employee_data_result(
        cls,
        file1_id: str,
        file2_id: str,
        file1_label: str,
        file2_label: str,
        result: Dict[str, Any],
        include_presence_issues: bool = True,
        column_pairs: Optional[List[Dict[str, Any]]] = None,
        id_columns: Optional[Dict[str, Optional[str]]] = None,
        tolerance: Optional[float] = None,
        match_mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        run_id = str(uuid.uuid4())
        now = cls._now()
        issue_rows = cls._issue_rows_from_result(result, file1_label, file2_label, include_presence_issues=include_presence_issues)
        # Read earlier decisions before this run exists, so it can't match itself.
        earlier = cls._earlier_decisions(file1_id, file2_id, file1_label, file2_label)
        carried = 0
        for issue in issue_rows:
            decision = earlier.get(cls._issue_fingerprint(issue))
            issue["_decision"] = decision
            carried += 1 if decision else 0

        summary = {
            "total_file1": result["total_file1"],
            "total_file2": result["total_file2"],
            "matched": result["matched"],
            "only_in_file1": result["only_in_file1"],
            "only_in_file2": result["only_in_file2"],
            "employees_with_differences": result["employees_with_differences"],
            "field_differences": result["field_differences"],
            "carried_forward_decisions": carried,
            # Kept so an investigation can line up every allowance/deduction column, not only
            # the ones that differed, and find employees by the ID columns the audit used.
            "column_pairs": column_pairs or [],
            "id_columns": id_columns or {},
            # The audit's numeric tolerance, so investigations treat small differences the same way.
            "tolerance": tolerance,
            # "name_for_unmatched" marks a follow-up run that covers only employees linked by
            # name; the dashboard summarises full audits, not these.
            "match_mode": match_mode or "id_only",
        }

        DBService.execute(
            """
            INSERT INTO reconciliation_runs (
                id, source_file1_id, source_file2_id, file1_label, file2_label,
                summary_json, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (run_id, file1_id, file2_id, file1_label, file2_label, DBService.dumps_json(summary), now, now),
        )

        insert_rows = []
        carried_audit_rows = []
        for issue in issue_rows:
            issue_id = str(uuid.uuid4())
            decision = issue.pop("_decision", None)
            status = decision["status"] if decision else "open"
            insert_rows.append((
                issue_id,
                run_id,
                issue["issue_type"],
                status,
                issue["employee_id"],
                issue["employee_name"],
                issue["field"],
                issue["old_value"],
                issue["new_value"],
                issue["difference"],
                issue["confidence"],
                issue["suggested_action"],
                issue["explanation"],
                DBService.dumps_json(issue["source"]),
                decision.get("decision_note") if decision else None,
                decision.get("decided_by") if decision else None,
                decision.get("decided_at") if decision else None,
                now,
                now,
            ))
            if decision:
                decided = f" by {decision['decided_by']}" if decision.get("decided_by") else ""
                when = str(decision.get("decided_at") or decision.get("run_created_at") or "")[:10]
                note = f"Kept the {status} decision made{decided}" + (f" on {when}" if when else "") + " in an earlier run"
                if decision.get("decision_note"):
                    note += f": {decision['decision_note']}"
                carried_audit_rows.append((
                    str(uuid.uuid4()), run_id, issue_id, "carried_forward", "system", note, "open", status, now,
                ))

        DBService.execute_many(
            """
            INSERT INTO reconciliation_issues (
                id, run_id, issue_type, status, employee_id, employee_name, field,
                old_value, new_value, difference, confidence, suggested_action,
                explanation, source_json, decision_note, decided_by, decided_at,
                created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            insert_rows,
        )

        created_note = f"Created {len(issue_rows)} reconciliation issues"
        if carried:
            created_note += f"; kept {carried} decision(s) from earlier runs on these files"
        cls._record_audit(run_id, None, "created", "system", created_note, None, None)
        cls._insert_audit_rows(carried_audit_rows)
        return cls.get_run(run_id)

    @classmethod
    def _insert_audit_rows(cls, rows: List[tuple]) -> None:
        DBService.execute_many(
            """
            INSERT INTO reconciliation_audit (
                id, run_id, issue_id, action, actor, note, before_status, after_status, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )

    @classmethod
    def _record_audit(
        cls,
        run_id: str,
        issue_id: Optional[str],
        action: str,
        actor: str,
        note: Optional[str],
        before_status: Optional[str],
        after_status: Optional[str],
    ) -> None:
        DBService.execute(
            """
            INSERT INTO reconciliation_audit (
                id, run_id, issue_id, action, actor, note, before_status, after_status, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (str(uuid.uuid4()), run_id, issue_id, action, actor, note, before_status, after_status, cls._now()),
        )

    @classmethod
    def list_runs(cls) -> List[Dict[str, Any]]:
        rows = DBService.fetch_all("SELECT * FROM reconciliation_runs ORDER BY updated_at DESC")
        return [cls._parse_run(row) for row in rows]

    @classmethod
    def get_run(cls, run_id: str) -> Dict[str, Any]:
        run_row = DBService.fetch_one("SELECT * FROM reconciliation_runs WHERE id = ?", (run_id,))
        if not run_row:
            raise ValueError("Reconciliation run not found")

        issue_rows = DBService.fetch_all(
            """
            SELECT * FROM reconciliation_issues
            WHERE run_id = ?
            ORDER BY
                CASE status WHEN 'open' THEN 0 WHEN 'approved' THEN 1 WHEN 'rejected' THEN 2 ELSE 3 END,
                issue_type,
                employee_id
            """,
            (run_id,),
        )
        # Only the latest entries ride along with the run (it is fetched after every click);
        # reports and exports read the complete trail through get_audit_trail().
        audit_rows = cls.get_audit_trail(run_id, limit=RECENT_AUDIT_LIMIT)
        audit_count = DBService.fetch_one(
            "SELECT COUNT(*) AS n FROM reconciliation_audit WHERE run_id = ?", (run_id,)
        )["n"]
        run = cls._parse_run(run_row)
        issues = [cls._parse_issue(row) for row in issue_rows]
        status_counts: Dict[str, int] = {}
        type_counts: Dict[str, int] = {}
        for issue in issues:
            status_counts[issue["status"]] = status_counts.get(issue["status"], 0) + 1
            type_counts[issue["issue_type"]] = type_counts.get(issue["issue_type"], 0) + 1

        run["issues"] = issues
        run["status_counts"] = status_counts
        run["type_counts"] = type_counts
        run["audit"] = audit_rows
        run["audit_count"] = audit_count
        return run

    @classmethod
    def get_audit_trail(cls, run_id: str, limit: Optional[int] = None) -> List[Dict[str, Any]]:
        """Every recorded action on a run, newest first. Pass limit for just the latest."""
        query = "SELECT * FROM reconciliation_audit WHERE run_id = ? ORDER BY created_at DESC, rowid DESC"
        params: tuple = (run_id,)
        if limit is not None:
            query += " LIMIT ?"
            params = (run_id, int(limit))
        return DBService.fetch_all(query, params)

    @classmethod
    def get_employee_bundle(
        cls,
        run_id: str,
        employee_id: str,
        breakdown_file_id: Optional[str] = None,
        breakdown_id_col: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Pull an employee's full row(s) from both source files plus their flagged issues.

        Also lines up every allowance and deduction component across the two files, and, when
        a breakdown file for File 1 is given, traces where the difference most likely is."""
        run = cls.get_run(run_id)
        target = str(employee_id).strip().lower()

        issues = [
            issue for issue in run["issues"]
            if str(issue.get("employee_id") or "").strip().lower() == target
        ]
        file1_targets = {target}
        file2_targets = {target}
        for issue in issues:
            source = issue.get("source") or {}
            if source.get("file1_id") is not None:
                file1_targets.add(str(source["file1_id"]).strip().lower())
            if source.get("file2_id") is not None:
                file2_targets.add(str(source["file2_id"]).strip().lower())

        df1 = FileService.get_dataframe(run["source_file1_id"])
        df2 = FileService.get_dataframe(run["source_file2_id"])
        id_columns = run.get("summary", {}).get("id_columns") or {}
        id_col1 = cls._employee_id_column(df1, id_columns.get("file1"), file1_targets)
        id_col2 = cls._employee_id_column(df2, id_columns.get("file2"), file2_targets)

        def _rows_for(df: Optional[pd.DataFrame], id_col: Optional[str], targets: set) -> List[Dict[str, Any]]:
            if df is None or id_col is None:
                return []
            mask = df[id_col].astype(str).str.strip().str.lower().isin(targets)
            return [cls._json_safe_row(row) for row in df[mask].to_dict("records")]

        file1_rows = _rows_for(df1, id_col1, file1_targets)
        file2_rows = _rows_for(df2, id_col2, file2_targets)

        if not file1_rows and not file2_rows and not issues:
            raise ValueError(f"No records found for employee '{employee_id}' in this run")

        employee_name = next((i["employee_name"] for i in issues if i.get("employee_name")), None)
        if not employee_name:
            for row in file1_rows + file2_rows:
                for key, value in row.items():
                    if "name" in str(key).lower() and value:
                        employee_name = value
                        break
                if employee_name:
                    break

        # Columns that actually differ between the two files for this employee -- these are
        # the only fields worth sending to the AI, since identical fields can't explain a difference.
        file1_diff_columns: set = set()
        file2_diff_columns: set = set()
        for issue in issues:
            source = issue.get("source") or {}
            col1 = source.get("file1_column")
            col2 = source.get("file2_column")
            if col1:
                file1_diff_columns.add(col1)
            if col2:
                file2_diff_columns.add(col2)
            if not col1 and not col2 and issue.get("field"):
                file1_diff_columns.add(issue["field"])
                file2_diff_columns.add(issue["field"])

        definitions = definitions_lookup()
        known_pairs = [
            (pair.get("file1"), pair.get("file2"))
            for pair in run.get("summary", {}).get("column_pairs") or []
            if pair.get("file1") and pair.get("file2")
        ] or [
            ((issue.get("source") or {}).get("file1_column"), (issue.get("source") or {}).get("file2_column"))
            for issue in issues
            if (issue.get("source") or {}).get("file1_column") and (issue.get("source") or {}).get("file2_column")
        ]
        file1_row = file1_rows[0] if file1_rows else None
        file2_row = file2_rows[0] if file2_rows else None
        tolerance = cls._run_tolerance(run, issues)

        bundle = {
            "run_id": run_id,
            "employee_id": employee_id,
            "employee_name": employee_name,
            "file1_label": run["file1_label"],
            "file2_label": run["file2_label"],
            "file1_rows": file1_rows,
            "file2_rows": file2_rows,
            "file1_diff_columns": sorted(file1_diff_columns),
            "file2_diff_columns": sorted(file2_diff_columns),
            "issues": issues,
            "tolerance": tolerance,
            "components": compare_groups(file1_row, file2_row, known_pairs, definitions, tolerance),
            "issue_groups": sorted({
                group for group in (ISSUE_TYPE_GROUP.get(issue.get("issue_type")) for issue in issues) if group
            }),
        }
        if breakdown_file_id:
            bundle["breakdown"] = cls._trace_employee_breakdown(
                breakdown_file_id, breakdown_id_col, file1_targets, file1_row, file2_row,
                run["file1_label"], run["file2_label"], definitions, tolerance,
            )
        return bundle

    @staticmethod
    def _run_tolerance(run: Dict[str, Any], issues: List[Dict[str, Any]]) -> float:
        """The audit's numeric tolerance. Runs saved before it was stored fall back to the
        threshold most of their amount issues were checked against."""
        stored = (run.get("summary") or {}).get("tolerance")
        if isinstance(stored, (int, float)) and stored >= 0:
            return float(stored)
        thresholds = Counter(
            float(source["threshold"])
            for source in ((issue.get("source") or {}) for issue in issues)
            if isinstance(source.get("threshold"), (int, float))
        )
        return thresholds.most_common(1)[0][0] if thresholds else MONEY_TOLERANCE

    @classmethod
    def _employee_id_column(cls, df: Optional[pd.DataFrame], stored: Optional[str], targets: set) -> Optional[str]:
        """The ID column the audit used; for older runs that did not store it, the column that
        actually contains this employee's ID, then the usual name-based guess."""
        if df is None:
            return None
        if stored in df.columns:
            return stored
        keys = {cls._id_key(t) for t in targets if t}
        best, best_hits = None, 0
        for column in df.columns:
            hits = int(df[column].map(cls._id_key).isin(keys).sum())
            if 0 < hits and (best is None or hits < best_hits):
                # Fewest hits wins: an ID column holds this employee once, a shared code many times.
                best, best_hits = column, hits
        return best if best is not None else cls._find_id_column(df)

    @staticmethod
    def _id_key(value: Any) -> str:
        """Comparable employee ID: trimmed, lower case, and 30007.0 read as 30007."""
        text = str(value if value is not None else "").strip().lower()
        return text[:-2] if re.fullmatch(r"\d+\.0", text) else text

    @classmethod
    def _trace_employee_breakdown(
        cls,
        breakdown_file_id: str,
        breakdown_id_col: Optional[str],
        file1_targets: set,
        file1_row: Optional[Dict[str, Any]],
        file2_row: Optional[Dict[str, Any]],
        file1_label: str,
        file2_label: str,
        definitions: Dict[str, str],
        tolerance: float = MONEY_TOLERANCE,
    ) -> Dict[str, Any]:
        df = FileService.get_dataframe(breakdown_file_id)
        if df is None:
            return {"found": False, "error": "The breakdown file could not be loaded."}
        id_col = breakdown_id_col if breakdown_id_col in df.columns else cls._find_id_column(df)
        if id_col is None:
            return {"found": False, "error": "No employee ID column was found in the breakdown file."}
        targets = {cls._id_key(t) for t in file1_targets}
        matches = df[df[id_col].map(cls._id_key).isin(targets)]
        if matches.empty:
            return {"found": False, "id_column": str(id_col), "error": "This employee is not in the breakdown file."}
        breakdown_row = cls._json_safe_row(matches.iloc[0].to_dict())
        trace = trace_breakdown(breakdown_row, file1_row, file2_row, file1_label, file2_label, definitions, tolerance)
        trace["id_column"] = str(id_col)
        trace["row"] = breakdown_row
        trace["duplicate_rows"] = int(len(matches) - 1)
        return trace

    @staticmethod
    def _clean_decision_input(action: str, actor: Optional[str], note: Optional[str]) -> tuple:
        """Validate an action and tidy who made it and why.

        A rejection must say why: a rejected difference is a payroll error someone has to
        correct, and the reason is what they need to correct it."""
        if action not in VALID_ACTIONS:
            raise ValueError(f"Invalid action '{action}'")
        clean_actor = re.sub(r"\s+", " ", str(actor or "")).strip()[:MAX_ACTOR_LENGTH] or DEFAULT_ACTOR
        clean_note = str(note or "").strip()[:MAX_NOTE_LENGTH] or None
        if action == "reject" and not clean_note:
            raise ValueError("A reason is required to reject an issue")
        return clean_actor, clean_note

    @classmethod
    def _apply_action(
        cls,
        run_id: str,
        issue_ids: List[str],
        action: str,
        actor: Optional[str],
        note: Optional[str],
    ) -> int:
        """Set the status of issues in a run, store the decision on each and log it.

        Issues already in the target status are left alone, so repeating an action does
        not add noise to the audit trail. Returns how many issues changed."""
        clean_actor, clean_note = cls._clean_decision_input(action, actor, note)
        after_status = ACTION_STATUS[action]
        if not issue_ids:
            return 0

        rows: List[Dict[str, Any]] = []
        unique_ids = list(dict.fromkeys(issue_ids))
        for start in range(0, len(unique_ids), 900):  # stay under SQLite's parameter limit
            chunk = unique_ids[start:start + 900]
            placeholders = ",".join("?" for _ in chunk)
            rows.extend(DBService.fetch_all(
                f"SELECT id, status FROM reconciliation_issues WHERE id IN ({placeholders}) AND run_id = ?",
                (*chunk, run_id),
            ))

        now = cls._now()
        reopening = after_status == "open"
        changed = [row for row in rows if row["status"] != after_status]
        DBService.execute_many(
            """
            UPDATE reconciliation_issues
            SET status = ?, decision_note = ?, decided_by = ?, decided_at = ?, updated_at = ?
            WHERE id = ? AND run_id = ?
            """,
            [
                (
                    after_status,
                    None if reopening else clean_note,
                    None if reopening else clean_actor,
                    None if reopening else now,
                    now,
                    row["id"],
                    run_id,
                )
                for row in changed
            ],
        )
        cls._insert_audit_rows([
            (str(uuid.uuid4()), run_id, row["id"], action, clean_actor, clean_note, row["status"], after_status, now)
            for row in changed
        ])
        if changed:
            DBService.execute("UPDATE reconciliation_runs SET updated_at = ? WHERE id = ?", (now, run_id))
        return len(changed)

    @classmethod
    def apply_issue_action(
        cls,
        run_id: str,
        issue_id: str,
        action: str,
        actor: str = DEFAULT_ACTOR,
        note: Optional[str] = None,
    ) -> Dict[str, Any]:
        cls._clean_decision_input(action, actor, note)
        row = DBService.fetch_one(
            "SELECT id FROM reconciliation_issues WHERE id = ? AND run_id = ?",
            (issue_id, run_id),
        )
        if not row:
            raise ValueError("Reconciliation issue not found")
        cls._apply_action(run_id, [issue_id], action, actor, note)
        return cls.get_run(run_id)

    @classmethod
    def apply_bulk_issue_action(
        cls,
        run_id: str,
        issue_ids: List[str],
        action: str,
        actor: str = DEFAULT_ACTOR,
        note: Optional[str] = None,
    ) -> Dict[str, Any]:
        if action == "approve":
            cls._check_bulk_approval(run_id, issue_ids, note)
        cls._apply_action(run_id, issue_ids, action, actor, note)
        return cls.get_run(run_id)

    @staticmethod
    def _approval_scope(issue: Dict[str, Any]) -> str:
        """What kind of change an issue is: its field, or its type when it has no field
        (new hires, resignations)."""
        field = re.sub(r"\s+", " ", str(issue.get("field") or "")).strip().lower()
        return f"field:{field}" if field else f"type:{issue.get('issue_type')}"

    @classmethod
    def _check_bulk_approval(cls, run_id: str, issue_ids: List[str], note: Optional[str]) -> None:
        """A bulk approval must be a decision someone can explain: it needs a reason, and it
        covers one kind of change (one field, e.g. an annual raise to Basic Salary) or one
        employee (e.g. everything a promotion changed). Approval feeds the HR update export,
        so approving thousands of unrelated changes in one click is refused."""
        unique_ids = list(dict.fromkeys(issue_ids))
        rows: List[Dict[str, Any]] = []
        for start in range(0, len(unique_ids), 900):  # stay under SQLite's parameter limit
            chunk = unique_ids[start:start + 900]
            placeholders = ",".join("?" for _ in chunk)
            rows.extend(DBService.fetch_all(
                f"SELECT id, status, issue_type, employee_id, field FROM reconciliation_issues "
                f"WHERE id IN ({placeholders}) AND run_id = ?",
                (*chunk, run_id),
            ))
        changing = [row for row in rows if row["status"] != "approved"]
        if len(changing) <= 1:
            return
        if not str(note or "").strip():
            raise ValueError("A reason is required to approve several issues at once")
        scopes = {cls._approval_scope(row) for row in changing}
        employees = {cls._string_value(row.get("employee_id")) for row in changing}
        if len(scopes) > 1 and len(employees) > 1:
            raise ValueError(
                f"A bulk approval must cover one field or one employee; these {len(changing):,} issues "
                f"span {len(scopes):,} fields and {len(employees):,} employees. Narrow it to one field or one employee first."
            )

    @classmethod
    def export_approved_updates(cls, run_id: str) -> Dict[str, Any]:
        run = cls.get_run(run_id)
        approved = [issue for issue in run["issues"] if issue["status"] == "approved"]

        update_rows = []
        new_hire_rows = []
        resignation_rows = []
        for issue in approved:
            if issue["issue_type"] == "potential_new_hire":
                row = issue["source"].copy()
                row["Suggested Action"] = "Onboard employee"
                new_hire_rows.append(row)
            elif issue["issue_type"] == "potential_resignation":
                row = issue["source"].copy()
                row["Suggested Action"] = "Review offboarding"
                resignation_rows.append(row)
            else:
                update_rows.append({
                    "Employee": issue["employee_id"],
                    "Employee Name": issue["employee_name"],
                    "Field": issue["field"],
                    "Old Value": issue["old_value"],
                    "New Value": issue["new_value"],
                    "Issue Type": issue["issue_type"],
                    "Explanation": issue["explanation"],
                    "Approved By": issue.get("decided_by"),
                    "Approval Note": issue.get("decision_note"),
                })

        files: Dict[str, Dict[str, Any]] = {}
        if update_rows:
            df = pd.DataFrame(update_rows)
            file_id = FileService.create_new_file(df, "hr_update_file.csv")
            files["hr_updates"] = {"file_id": file_id, "records": len(df)}
        if new_hire_rows:
            df = pd.DataFrame(new_hire_rows)
            file_id = FileService.create_new_file(df, "new_employee_import_file.csv")
            files["new_employees"] = {"file_id": file_id, "records": len(df)}
        if resignation_rows:
            df = pd.DataFrame(resignation_rows)
            file_id = FileService.create_new_file(df, "resignation_review_file.csv")
            files["resignations"] = {"file_id": file_id, "records": len(df)}

        cls._record_audit(run_id, None, "exported", "system", f"Generated {len(files)} approved export file(s)", None, None)
        return {"run_id": run_id, "approved_issues": len(approved), "files": files}

    @classmethod
    def export_role_differences(cls, run_id: str) -> Dict[str, Any]:
        run = cls.get_run(run_id)
        role_issues = [
            issue for issue in run.get("issues", [])
            if issue.get("issue_type") == "rank_change"
        ]

        rows = []
        for issue in role_issues:
            rows.append({
                "Employee ID": issue.get("employee_id"),
                "Employee Name": issue.get("employee_name"),
                "Role Field": issue.get("field"),
                f"Role in {run.get('file1_label') or 'File 1'}": issue.get("old_value"),
                f"Role in {run.get('file2_label') or 'File 2'}": issue.get("new_value"),
                "Status": issue.get("status"),
                "Suggested Action": issue.get("suggested_action"),
                "Explanation": issue.get("explanation"),
            })

        files: Dict[str, Dict[str, Any]] = {}
        if rows:
            df = pd.DataFrame(rows)
            file_id = FileService.create_new_file(df, f"{run_id}_role_differences.csv")
            files["role_differences"] = {"file_id": file_id, "records": len(df)}

        cls._record_audit(
            run_id,
            None,
            "role_differences_exported",
            "system",
            f"Generated {len(files)} role difference export file(s)",
            None,
            None,
        )
        return {"run_id": run_id, "role_differences": len(role_issues), "files": files}

    @classmethod
    def export_investigated_differences(
        cls,
        run_id: str,
        employee_ids: List[str],
        issue_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        run = cls.get_run(run_id)
        targets = {
            str(employee_id).strip().lower()
            for employee_id in employee_ids
            if str(employee_id).strip()
        }
        if not targets:
            raise ValueError("Select at least one candidate to export")

        issues = [
            issue for issue in run.get("issues", [])
            if str(issue.get("employee_id") or "").strip().lower() in targets
        ]
        requested_issue_ids = {str(issue_id) for issue_id in issue_ids or [] if issue_id}
        if requested_issue_ids:
            issues = [issue for issue in issues if str(issue.get("id")) in requested_issue_ids]
            found_issue_ids = {str(issue.get("id")) for issue in issues}
            if found_issue_ids != requested_issue_ids:
                raise ValueError("Some displayed investigation issues are no longer available; reopen the investigation and retry")

        file1_label = run.get("file1_label") or "File 1"
        file2_label = run.get("file2_label") or "File 2"
        source_info = FileService.get_file_info(run.get("source_file1_id")) or {}
        payroll_info = FileService.get_file_info(run.get("source_file2_id")) or {}
        source_filename = source_info.get("filename") or file1_label
        payroll_filename = payroll_info.get("filename") or file2_label
        source_value_column = f"{file1_label}_value"
        payroll_value_column = f"{file2_label}_value"
        if file1_label == file2_label:
            source_value_column = f"{file1_label}_file1_value"
            payroll_value_column = f"{file2_label}_file2_value"

        def is_blank(value: Any) -> bool:
            if value is None:
                return True
            try:
                if pd.isna(value):
                    return True
            except (TypeError, ValueError):
                pass
            return str(value).strip() == ""

        def number_value(value: Any) -> Optional[float]:
            if is_blank(value) or isinstance(value, bool):
                return None
            text = str(value).strip().replace(",", "")
            if text.startswith("(") and text.endswith(")"):
                text = f"-{text[1:-1]}"
            text = re.sub(r"^[^0-9+-.]+|[^0-9.]+$", "", text)
            try:
                return float(text)
            except (TypeError, ValueError):
                return None

        def difference_type(issue: Dict[str, Any], source_value: Any, payroll_value: Any) -> str:
            issue_type = str(issue.get("issue_type") or "").lower()
            field = str(issue.get("field") or "").lower()
            if issue_type == "potential_new_hire" or (is_blank(source_value) and not is_blank(payroll_value)):
                return "missing_in_source"
            if issue_type == "potential_resignation" or (not is_blank(source_value) and is_blank(payroll_value)):
                return "missing_in_payroll"
            if "name" in field:
                return "name_mismatch"
            if any(token in field for token in ("account", "bank", "iban")):
                return "account_mismatch"
            if any(token in field for token in ("take home", "takehome", "net pay", "net salary")):
                return "take_home_difference"
            if "allowance" in field or issue_type == "allowance_change":
                return "allowance_difference"
            if any(token in field for token in ("deduction", "tax", "levy")) or "deduction" in issue_type:
                return "deduction_difference"
            if issue.get("difference") is not None or (
                number_value(source_value) is not None and number_value(payroll_value) is not None
            ):
                return "amount_difference"
            return "field_mismatch"

        detail_rows: List[Dict[str, Any]] = []
        for issue in issues:
            source = issue.get("source") or {}
            source_column = source.get("file1_column")
            payroll_column = source.get("file2_column")
            source_value = source.get("file1_value")
            payroll_value = source.get("file2_value")
            if is_blank(source_value) and not is_blank(issue.get("old_value")):
                source_value = issue.get("old_value")
            if is_blank(payroll_value) and not is_blank(issue.get("new_value")):
                payroll_value = issue.get("new_value")
            numeric_difference = issue.get("difference")
            if numeric_difference is None:
                source_number = number_value(source_value)
                payroll_number = number_value(payroll_value)
                if source_number is not None and payroll_number is not None:
                    numeric_difference = payroll_number - source_number
            classified_type = difference_type(issue, source_value, payroll_value)
            # Use the flagged difference's own name (as shown in the investigation panel) rather
            # than the raw source column(s), so every export row identifies its difference exactly
            # the way the reviewer saw it -- never a rolled-up/summarized label.
            actual_field_name = issue.get("field") or source_column or payroll_column or "Employee Status"
            detail_rows.append({
                "employee_id": issue.get("employee_id"),
                "employee_name": issue.get("employee_name") or source.get("file2_name") or source.get("file1_name"),
                "difference_type": classified_type,
                "field_name": actual_field_name,
                source_value_column: source_value,
                payroll_value_column: payroll_value,
                "numeric_difference": numeric_difference,
            })

        period_candidates = [payroll_filename, file2_label, source_filename, file1_label]
        month_names = {
            "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
            "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
            "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
            "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
        }
        period = None
        for candidate in period_candidates:
            text = str(candidate or "").lower()
            numeric_match = re.search(r"(20\d{2})[-_. ](0?[1-9]|1[0-2])", text)
            if numeric_match:
                period = f"{numeric_match.group(1)}-{int(numeric_match.group(2)):02d}"
                break
            month_match = re.search(
                r"(?<![a-z])(" + "|".join(month_names) + r")(?![a-z])[-_ ]*(20\d{2})"
                r"|(20\d{2})[-_ ]*(?<![a-z])(" + "|".join(month_names) + r")(?![a-z])",
                text,
            )
            if month_match:
                month_name = month_match.group(1) or month_match.group(4)
                year = month_match.group(2) or month_match.group(3)
                period = f"{year}-{month_names[month_name]:02d}"
                break
        if not period:
            period = str(run.get("created_at") or cls._now())[:7]

        dataframe = pd.DataFrame(detail_rows)
        run_suffix = re.sub(r"[^a-zA-Z0-9]", "", str(run_id))[:8] or "audit"
        filename = f"payroll_difference_details_{period}_{run_suffix}.csv"
        file_id = FileService.create_new_file(dataframe, filename)
        report_bytes = dataframe.to_csv(index=False).encode("utf-8-sig")

        cls._record_audit(
            run_id,
            None,
            "investigated_differences_exported",
            "system",
            f"Generated detailed payroll investigation export for {len(targets)} employee(s)",
            None,
            None,
        )
        return {
            "run_id": run_id,
            "candidates": len(targets),
            "differences": len(issues),
            "file": {"file_id": file_id, "records": len(dataframe), "filename": filename},
            "report_bytes": report_bytes,
        }

    DASHBOARD_GROUPS = (
        ("pay", "Pay", ("basic_salary_change", "annual_salary_change", "take_home_change", "salary_change")),
        ("allowances", "Allowances", ("allowance_change",)),
        ("statutory", "Statutory deductions", ("statutory_deduction_change",)),
        ("deductions", "Other deductions", ("non_statutory_deduction_change", "deduction_change")),
        ("details", "Employee details", ("rank_change", "branch_change", "field_mismatch")),
        ("people", "New hires & leavers", ("potential_new_hire", "potential_resignation", "possible_name_match")),
    )

    @classmethod
    def _is_name_followup_run(cls, run: Dict[str, Any]) -> bool:
        """A run made by "match by name", which audits only the employees linked by name.
        Newer runs say so in their summary; older ones are recognised by their name links,
        which only that kind of run creates."""
        mode = (run.get("summary") or {}).get("match_mode")
        if mode:
            return mode == "name_for_unmatched"
        row = DBService.fetch_one(
            """
            SELECT 1 AS found FROM reconciliation_issues
            WHERE run_id = ? AND (source_json LIKE '%unique_name_match%' OR source_json LIKE '%fuzzy_name_match%')
            LIMIT 1
            """,
            (run["id"],),
        )
        return bool(row)

    @staticmethod
    def _amount(issue: Dict[str, Any]) -> Optional[float]:
        """The money difference of an issue, or None for text and presence issues."""
        source = issue.get("source") or {}
        if str(source.get("comparison_type") or "").lower() not in ("currency", "number", "numeric"):
            return None
        try:
            value = float(issue.get("difference"))
        except (TypeError, ValueError):
            return None
        return value if math.isfinite(value) else None

    @classmethod
    def get_dashboard_summary(cls) -> Dict[str, Any]:
        runs = cls.list_runs()
        full_runs = [run for run in runs if not cls._is_name_followup_run(run)]
        latest = full_runs[0] if full_runs else (runs[0] if runs else None)
        if not latest:
            return {"has_data": False, "latest_run": None, "recent_runs": []}

        run = cls.get_run(latest["id"])
        issues = run.get("issues", [])
        status_counts = run.get("status_counts", {})
        summary = run.get("summary", {})

        # Where the differences are: counts, open counts and money per area of the payroll.
        group_of = {issue_type: key for key, _, types in cls.DASHBOARD_GROUPS for issue_type in types}
        groups = {key: {"key": key, "label": label, "count": 0, "open": 0, "amount": 0.0, "employees": set()}
                  for key, label, _ in cls.DASHBOARD_GROUPS}
        for issue in issues:
            group = groups[group_of.get(issue.get("issue_type"), "details")]
            group["count"] += 1
            group["open"] += 1 if issue.get("status") == "open" else 0
            group["employees"].add(issue.get("employee_id"))
            amount = cls._amount(issue)
            if amount is not None:
                group["amount"] += abs(amount)
        group_list = [
            dict(group, employees=len(group["employees"]), amount=round(group["amount"], 2))
            for group in groups.values() if group["count"]
        ]

        money_issues = [issue for issue in issues if cls._amount(issue) is not None]
        top_differences = [
            {
                "issue_id": issue["id"],
                "employee_id": issue.get("employee_id"),
                "employee_name": issue.get("employee_name"),
                "field": issue.get("field"),
                "issue_type": issue.get("issue_type"),
                "old_value": issue.get("old_value"),
                "new_value": issue.get("new_value"),
                "difference": cls._amount(issue),
                "status": issue.get("status"),
            }
            for issue in sorted(money_issues, key=lambda i: abs(cls._amount(i)), reverse=True)[:8]
        ]

        total = len(issues)
        open_count = int(status_counts.get("open", 0) or 0)
        review = {
            "total": total,
            "open": open_count,
            "approved": int(status_counts.get("approved", 0) or 0),
            "rejected": int(status_counts.get("rejected", 0) or 0),
            "ignored": int(status_counts.get("ignored", 0) or 0),
            "reviewed_pct": round(100 * (total - open_count) / total, 1) if total else 100.0,
        }

        open_by_run = {
            row["run_id"]: int(row["n"])
            for row in DBService.fetch_all(
                "SELECT run_id, COUNT(*) AS n FROM reconciliation_issues WHERE status = 'open' GROUP BY run_id"
            )
        }
        recent_runs = [
            {
                "id": item["id"],
                "file1_label": item["file1_label"],
                "file2_label": item["file2_label"],
                "matched": (item.get("summary") or {}).get("matched"),
                "only_in_file1": (item.get("summary") or {}).get("only_in_file1"),
                "only_in_file2": (item.get("summary") or {}).get("only_in_file2"),
                "field_differences": (item.get("summary") or {}).get("field_differences"),
                "open": open_by_run.get(item["id"], 0),
                "name_followup": item not in full_runs,
                "is_latest": item["id"] == run["id"],
                "created_at": item["created_at"],
                "updated_at": item["updated_at"],
            }
            for item in runs[:8]
        ]

        return {
            "has_data": True,
            "latest_run": {
                "id": run["id"],
                "file1_label": run["file1_label"],
                "file2_label": run["file2_label"],
                "created_at": run["created_at"],
                "updated_at": run["updated_at"],
                "tolerance": summary.get("tolerance"),
            },
            "people": {
                "matched": int(summary.get("matched", 0) or 0),
                "with_differences": int(summary.get("employees_with_differences", 0) or 0),
                "only_in_file1": int(summary.get("only_in_file1", 0) or 0),
                "only_in_file2": int(summary.get("only_in_file2", 0) or 0),
                "total_file1": int(summary.get("total_file1", 0) or 0),
                "total_file2": int(summary.get("total_file2", 0) or 0),
            },
            "review": review,
            "groups": group_list,
            "total_amount": round(sum(abs(cls._amount(i)) for i in money_issues), 2),
            "top_differences": top_differences,
            "status_counts": status_counts,
            "type_counts": run.get("type_counts", {}),
            "recent_runs": recent_runs,
        }

    @classmethod
    def generate_run_report(cls, run_id: str) -> Dict[str, Any]:
        run = cls.get_run(run_id)
        issues = run.get("issues", [])

        issues_sorted = sorted(
            issues,
            key=lambda issue: abs(float(issue.get("difference") or 0.0)),
            reverse=True,
        )

        high_impact = []
        for issue in issues_sorted[:15]:
            high_impact.append({
                "issue_id": issue["id"],
                "issue_type": issue["issue_type"],
                "employee_id": issue.get("employee_id"),
                "employee_name": issue.get("employee_name"),
                "field": issue.get("field"),
                "old_value": issue.get("old_value"),
                "new_value": issue.get("new_value"),
                "difference": issue.get("difference"),
                "status": issue.get("status"),
                "explanation": issue.get("explanation"),
            })

        totals = {
            "issues": len(issues),
            "open": int(run.get("status_counts", {}).get("open", 0) or 0),
            "approved": int(run.get("status_counts", {}).get("approved", 0) or 0),
            "rejected": int(run.get("status_counts", {}).get("rejected", 0) or 0),
            "ignored": int(run.get("status_counts", {}).get("ignored", 0) or 0),
        }

        return {
            "run": {
                "id": run["id"],
                "file1_label": run["file1_label"],
                "file2_label": run["file2_label"],
                "created_at": run["created_at"],
                "updated_at": run["updated_at"],
            },
            "summary": run.get("summary", {}),
            "status_counts": run.get("status_counts", {}),
            "type_counts": run.get("type_counts", {}),
            "totals": totals,
            "high_impact_issues": high_impact,
            "audit": run.get("audit", []),
            "audit_count": run.get("audit_count", len(run.get("audit", []))),
        }

    @classmethod
    def export_run_report(cls, run_id: str) -> Dict[str, Any]:
        report = cls.generate_run_report(run_id)
        run = cls.get_run(run_id)

        issue_rows = []
        for issue in run.get("issues", []):
            issue_rows.append({
                "Issue ID": issue["id"],
                "Issue Type": issue.get("issue_type"),
                "Status": issue.get("status"),
                "Employee ID": issue.get("employee_id"),
                "Employee Name": issue.get("employee_name"),
                "Field": issue.get("field"),
                "Old Value": issue.get("old_value"),
                "New Value": issue.get("new_value"),
                "Difference": issue.get("difference"),
                "Confidence": issue.get("confidence"),
                "Suggested Action": issue.get("suggested_action"),
                "Explanation": issue.get("explanation"),
                "Decision Note": issue.get("decision_note"),
                "Decided By": issue.get("decided_by"),
                "Decided At": issue.get("decided_at"),
                "Created At": issue.get("created_at"),
                "Updated At": issue.get("updated_at"),
            })

        audit_rows = []
        # The run only carries the latest entries; the report needs every one.
        for row in cls.get_audit_trail(run_id):
            audit_rows.append({
                "Audit ID": row.get("id"),
                "Issue ID": row.get("issue_id"),
                "Action": row.get("action"),
                "Actor": row.get("actor"),
                "Note": row.get("note"),
                "Before Status": row.get("before_status"),
                "After Status": row.get("after_status"),
                "Created At": row.get("created_at"),
            })

        summary_rows = []
        for key, value in report.get("totals", {}).items():
            summary_rows.append({"Metric": key, "Value": value})
        for key, value in report.get("summary", {}).items():
            summary_rows.append({"Metric": key, "Value": value})
        for key, value in report.get("type_counts", {}).items():
            summary_rows.append({"Metric": f"issue_type:{key}", "Value": value})

        files: Dict[str, Dict[str, Any]] = {}
        if summary_rows:
            summary_df = pd.DataFrame(summary_rows)
            summary_file_id = FileService.create_new_file(summary_df, f"{run_id}_summary_report.csv")
            files["summary_report"] = {"file_id": summary_file_id, "records": len(summary_df)}

        if issue_rows:
            issues_df = pd.DataFrame(issue_rows)
            issues_file_id = FileService.create_new_file(issues_df, f"{run_id}_issue_report.csv")
            files["issues_report"] = {"file_id": issues_file_id, "records": len(issues_df)}

        if audit_rows:
            audit_df = pd.DataFrame(audit_rows)
            audit_file_id = FileService.create_new_file(audit_df, f"{run_id}_audit_report.csv")
            files["audit_report"] = {"file_id": audit_file_id, "records": len(audit_df)}

        cls._record_audit(run_id, None, "report_exported", "system", f"Generated {len(files)} report export file(s)", None, None)
        return {"run_id": run_id, "files": files, "report": report}
