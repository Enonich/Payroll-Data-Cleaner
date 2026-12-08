"""Review decisions: carried into re-runs, fully audited, with reasons and reviewer names."""
import pandas as pd
import pytest

from app.services.db_service import DBService
from app.services.reconciliation_service import RECENT_AUDIT_LIMIT, ReconciliationService


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    monkeypatch.setattr(DBService, "_db_path", tmp_path / "test.db")
    monkeypatch.setattr(DBService, "_initialized", False)
    yield


def _result(differences):
    """A minimal comparison result with the given (employee_id, field, old, new) differences."""
    rows = [
        {
            "employee_id": emp,
            "file1_name": f"Employee {emp}",
            "field": field,
            "file1_value": old,
            "file2_value": new,
            "difference": new - old,
            "file1_column": field,
            "file2_column": field,
        }
        for emp, field, old, new in differences
    ]
    empty = pd.DataFrame()
    return {
        "total_file1": 10, "total_file2": 10, "matched": 10,
        "only_in_file1": 0, "only_in_file2": 0,
        "employees_with_differences": len({d[0] for d in differences}),
        "field_differences": len(differences),
        "mismatches_df": pd.DataFrame(rows),
        "only_in_file1_df": empty,
        "only_in_file2_df": empty,
    }


def _run(differences, file1="f1", file2="f2", label1="April.xlsx", label2="May.xlsx"):
    return ReconciliationService.create_run_from_employee_data_result(
        file1, file2, label1, label2, _result(differences), include_presence_issues=False,
    )


def _issue(run, employee_id, field):
    return next(i for i in run["issues"] if i["employee_id"] == employee_id and i["field"] == field)


BASE = [("E1", "Basic Salary", 1000.0, 1100.0), ("E2", "Basic Salary", 2000.0, 2000.5), ("E3", "Rent Allowance", 300.0, 0.0)]


def test_issue_rows_come_from_the_minimal_result():
    run = _run(BASE)
    assert len(run["issues"]) == 3, [i["field"] for i in run["issues"]]


def test_decisions_are_kept_when_the_same_files_are_audited_again():
    first = _run(BASE)
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E1", "Basic Salary")["id"], "approve", "Ama", "Promotion letter on file")
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E3", "Rent Allowance")["id"], "reject", "Ama", "Allowance was not stopped")

    second = _run(BASE)

    e1 = _issue(second, "E1", "Basic Salary")
    assert (e1["status"], e1["decided_by"], e1["decision_note"]) == ("approved", "Ama", "Promotion letter on file")
    assert _issue(second, "E3", "Rent Allowance")["status"] == "rejected"
    assert _issue(second, "E2", "Basic Salary")["status"] == "open"
    assert second["summary"]["carried_forward_decisions"] == 2
    carried = [a for a in second["audit"] if a["action"] == "carried_forward"]
    assert len(carried) == 2 and all(a["actor"] == "system" for a in carried)


def test_a_decision_is_not_kept_when_the_values_changed():
    first = _run(BASE)
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E1", "Basic Salary")["id"], "approve")

    second = _run([("E1", "Basic Salary", 1000.0, 1250.0)] + BASE[1:])

    assert _issue(second, "E1", "Basic Salary")["status"] == "open"


def test_a_reopened_issue_is_not_restored_from_an_older_run():
    first = _run(BASE)
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E1", "Basic Salary")["id"], "approve")
    second = _run(BASE)
    ReconciliationService.apply_issue_action(second["id"], _issue(second, "E1", "Basic Salary")["id"], "reopen")

    third = _run(BASE)

    assert _issue(third, "E1", "Basic Salary")["status"] == "open"


def test_decisions_carry_over_for_a_reupload_with_the_same_labels():
    first = _run(BASE, file1="old-upload-1", file2="old-upload-2")
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E1", "Basic Salary")["id"], "ignore", "Ama", "Rounding")

    second = _run(BASE, file1="new-upload-1", file2="new-upload-2")

    assert _issue(second, "E1", "Basic Salary")["status"] == "ignored"


def test_decisions_do_not_leak_between_unrelated_file_pairs():
    first = _run(BASE)
    ReconciliationService.apply_issue_action(first["id"], _issue(first, "E1", "Basic Salary")["id"], "approve")

    other = _run(BASE, file1="x1", file2="x2", label1="Branch A.xlsx", label2="Branch B.xlsx")

    assert all(i["status"] == "open" for i in other["issues"])


def test_the_full_audit_trail_is_kept_beyond_the_recent_entries():
    differences = [(f"E{n}", "Basic Salary", 1000.0, 1000.0 + n) for n in range(1, 81)]
    run = _run(differences)
    ReconciliationService.apply_bulk_issue_action(run["id"], [i["id"] for i in run["issues"]], "approve", "Ama")

    refreshed = ReconciliationService.get_run(run["id"])
    trail = ReconciliationService.get_audit_trail(run["id"])

    assert len(refreshed["audit"]) == RECENT_AUDIT_LIMIT
    assert refreshed["audit_count"] == 81  # 1 "created" + 80 approvals
    assert len(trail) == 81
    assert sum(1 for a in trail if a["action"] == "approve") == 80


def test_repeating_an_action_does_not_add_audit_noise():
    run = _run(BASE)
    issue_id = _issue(run, "E1", "Basic Salary")["id"]
    ReconciliationService.apply_issue_action(run["id"], issue_id, "approve")
    ReconciliationService.apply_issue_action(run["id"], issue_id, "approve")

    approvals = [a for a in ReconciliationService.get_audit_trail(run["id"]) if a["action"] == "approve"]
    assert len(approvals) == 1


def test_reject_requires_a_reason():
    run = _run(BASE)
    issue_id = _issue(run, "E1", "Basic Salary")["id"]
    with pytest.raises(ValueError, match="reason"):
        ReconciliationService.apply_issue_action(run["id"], issue_id, "reject", "Ama", "   ")
    with pytest.raises(ValueError, match="reason"):
        ReconciliationService.apply_bulk_issue_action(run["id"], [issue_id], "reject", "Ama", None)
    assert _issue(ReconciliationService.get_run(run["id"]), "E1", "Basic Salary")["status"] == "open"


def test_reviewer_and_reason_are_recorded_and_cleared_on_reopen():
    run = _run(BASE)
    issue_id = _issue(run, "E2", "Basic Salary")["id"]

    after = ReconciliationService.apply_issue_action(run["id"], issue_id, "ignore", "  Kofi   Mensah ", " Rounding ")
    issue = _issue(after, "E2", "Basic Salary")
    assert (issue["decided_by"], issue["decision_note"]) == ("Kofi Mensah", "Rounding")
    assert issue["decided_at"]
    entry = next(a for a in after["audit"] if a["action"] == "ignore")
    assert (entry["actor"], entry["note"]) == ("Kofi Mensah", "Rounding")

    reopened = _issue(ReconciliationService.apply_issue_action(run["id"], issue_id, "reopen"), "E2", "Basic Salary")
    assert reopened["status"] == "open"
    assert reopened["decided_by"] is None and reopened["decision_note"] is None


def test_blank_reviewer_falls_back_to_default_name():
    run = _run(BASE)
    after = ReconciliationService.apply_issue_action(run["id"], _issue(run, "E1", "Basic Salary")["id"], "approve", "", None)
    assert _issue(after, "E1", "Basic Salary")["decided_by"] == "Payroll Officer"
