from app.services.comparison_service import ComparisonService
from app.services.reconciliation_service import ReconciliationService
import pandas as pd


def test_compare_employee_data_without_name_mapping():
    df1 = pd.DataFrame([
        {"id": "EMP001", "name": "John Doe", "Total Allowance": 500.0},
        {"id": "EMP002", "name": "Jane Smith", "Total Allowance": 600.0},
    ])
    df2 = pd.DataFrame([
        {"id": "EMP001", "name": "John  Doe", "Taxable Allowance": 500.0}, # Name has extra space
        {"id": "EMP002", "name": "Jane Smith", "Taxable Allowance": 650.0}, # Difference of 50.0
    ])

    column_mappings = [
        {"file1": "Total Allowance", "file2": "Taxable Allowance", "label": "Total Allowance / Taxable Allowance", "type": "currency"}
    ]

    result = ComparisonService.compare_employee_data(
        df1, df2,
        id_col1="id", id_col2="id",
        column_mappings=column_mappings,
        name_col1="name", name_col2="name",
        normalize_ids=True,
        keep_digits=0,
        tolerance=0.01,
        match_unmatched_by_name=False
    )

    mismatches = result["mismatches_df"]
    assert len(mismatches) == 1
    assert mismatches.iloc[0]["employee_id"] == "EMP002"
    assert mismatches.iloc[0]["field"] == "Total Allowance / Taxable Allowance"
    assert mismatches.iloc[0]["difference"] == 50.0


def test_name_column_can_also_be_the_employee_id_column():
    df1 = pd.DataFrame([{"Name": "Alice Smith", "5% PF": 100.0}])
    df2 = pd.DataFrame([{"Name": "Alice Smith", "Tier 3 Provident Fund Employer": 120.0}])

    result = ComparisonService.compare_employee_data(
        df1,
        df2,
        id_col1="Name",
        id_col2="Name",
        column_mappings=[{
            "file1": "5% PF",
            "file2": "Tier 3 Provident Fund Employer",
            "label": "5% PF / Tier 3 Provident Fund Employer",
            "type": "currency",
        }],
        name_col1="Name",
        name_col2="Name",
    )

    mismatch = result["mismatches_df"].iloc[0]
    assert mismatch["file1_id"] == "Alice Smith"
    assert mismatch["file2_id"] == "Alice Smith"
    assert mismatch["file1_name"] == "Alice Smith"
    assert mismatch["file2_name"] == "Alice Smith"


def test_text_mappings_treat_empty_dash_and_formatted_amounts_as_numeric_equivalents():
    df1 = pd.DataFrame([
        {"id": "EMP001", "Allowance": "0.00"},
        {"id": "EMP002", "Allowance": ""},
        {"id": "EMP003", "Allowance": "1,540.00"},
        {"id": "EMP004", "Allowance": "1,540.00"},
        {"id": "EMP005", "Allowance": "001"},
    ])
    df2 = pd.DataFrame([
        {"id": "EMP001", "Allowance": "-"},
        {"id": "EMP002", "Allowance": "0"},
        {"id": "EMP003", "Allowance": "1540"},
        {"id": "EMP004", "Allowance": "1,500.00"},
        {"id": "EMP005", "Allowance": "1"},
    ])

    result = ComparisonService.compare_employee_data(
        df1,
        df2,
        id_col1="id",
        id_col2="id",
        column_mappings=[{"file1": "Allowance", "file2": "Allowance", "type": "text"}],
    )

    assert result["mismatches_df"]["employee_id"].tolist() == ["EMP004", "EMP005"]


def test_name_based_audit_compares_mapped_fields_for_id_unmatched_employees():
    df1 = pd.DataFrame([
        {"id": "OLD-100", "name": "Rosemary Appiah", "Fuel": 500.0},
        {"id": "SAME-200", "name": "Regular Person", "Fuel": 10.0},
        {"id": "ONLY-1", "name": "Unpaired One", "Fuel": 100.0},
    ])
    df2 = pd.DataFrame([
        {"id": "NEW-100", "name": "Appiah  Rosemary", "Fuel": 600.0},
        {"id": "SAME-200", "name": "Regular Person", "Fuel": 25.0},
        {"id": "ONLY-2", "name": "Unpaired Two", "Fuel": 100.0},
    ])

    result = ComparisonService.compare_employee_data(
        df1,
        df2,
        id_col1="id",
        id_col2="id",
        column_mappings=[{"file1": "Fuel", "file2": "Fuel", "label": "Fuel", "type": "currency"}],
        name_col1="name",
        name_col2="name",
        match_unmatched_by_name=True,
    )

    mismatches = result["mismatches_df"]
    name_matched_issues = mismatches[mismatches["employee_id"] == "NEW-100"]
    assert result["matched_by_name"] == 1
    assert result["matched"] == 1
    assert set(name_matched_issues["field"]) == {"Employee ID", "Fuel"}
    assert name_matched_issues.loc[name_matched_issues["field"] == "Fuel", "difference"].iloc[0] == 100.0
    assert "SAME-200" not in mismatches["employee_id"].tolist()
    assert result["only_in_file1_df"]["id"].tolist() == ["ONLY-1"]
    assert result["only_in_file2_df"]["id"].tolist() == ["ONLY-2"]


def test_issue_rows_without_presence_issues():
    result = {
        "mismatches_df": pd.DataFrame([
            {
                "employee_id": "EMP001",
                "field": "Total Allowance / Taxable Allowance",
                "file1_value": 500.0,
                "file2_value": 600.0,
                "file1_name": "John Doe",
                "file2_name": "John Doe",
            }
        ]),
        "only_in_file1_df": pd.DataFrame([{"id": "EMP003", "name": "Sam Solo"}]),
        "only_in_file2_df": pd.DataFrame([{"id": "EMP004", "name": "New Person"}]),
    }

    issues_with_presence = ReconciliationService._issue_rows_from_result(
        result, "File 1", "File 2", include_presence_issues=True
    )
    issues_without_presence = ReconciliationService._issue_rows_from_result(
        result, "File 1", "File 2", include_presence_issues=False
    )

    # With presence issues: 1 field mismatch + 2 presence issues (Employee Status)
    assert len(issues_with_presence) == 3
    assert any(i["field"] == "Employee Status" for i in issues_with_presence)

    # Without presence issues (Column comparison mode): ONLY 1 field mismatch, 0 Employee Status issues
    assert len(issues_without_presence) == 1
    assert issues_without_presence[0]["field"] == "Total Allowance / Taxable Allowance"
    assert not any(i["field"] == "Employee Status" for i in issues_without_presence)


# ── Similar-name linking for employees whose IDs differ ──────────────────────────

def _name_audit(file1_rows, file2_rows, mappings=None):
    return ComparisonService.compare_employee_data(
        pd.DataFrame(file1_rows),
        pd.DataFrame(file2_rows),
        id_col1="id",
        id_col2="id",
        column_mappings=mappings or [{"file1": "Fuel", "file2": "Fuel", "label": "Fuel", "type": "currency"}],
        name_col1="name",
        name_col2="name",
        match_unmatched_by_name=True,
    )


def _linked_pairs(result):
    rows = result["mismatches_df"]
    if rows.empty:
        return set()
    id_rows = rows[rows["field"] == "Employee ID"]
    return set(zip(id_rows["file1_id"], id_rows["file2_id"]))


def test_slightly_different_name_is_linked_and_its_fields_compared():
    result = _name_audit(
        [{"id": "OLD-1", "name": "Rosemary Appiah", "Fuel": 500.0}],
        [{"id": "NEW-1", "name": "Rosemary Apiah", "Fuel": 650.0}],
    )

    assert _linked_pairs(result) == {("OLD-1", "NEW-1")}
    assert result["matched_by_similar_name"] == 1
    rows = result["mismatches_df"]
    fuel = rows[rows["field"] == "Fuel"].iloc[0]
    assert fuel["difference"] == 150.0
    assert fuel["matching_method"] == "fuzzy_name_match"
    assert 88 <= fuel["name_match_score"] < 100


def test_initial_extra_middle_name_and_joined_words_are_linked():
    result = _name_audit(
        [
            {"id": "A1", "name": "Kwame Mensah", "Fuel": 1.0},
            {"id": "A2", "name": "Ama Serwaa Bonsu", "Fuel": 1.0},
            {"id": "A3", "name": "Abdul-Rahman Musah", "Fuel": 1.0},
        ],
        [
            {"id": "B1", "name": "K. Mensah", "Fuel": 1.0},
            {"id": "B2", "name": "Bonsu Ama", "Fuel": 1.0},
            {"id": "B3", "name": "ABDULRAHMAN MUSAH", "Fuel": 1.0},
        ],
    )
    assert _linked_pairs(result) == {("A1", "B1"), ("A2", "B2"), ("A3", "B3")}


def test_different_people_sharing_a_surname_are_never_linked_or_suggested():
    result = _name_audit(
        [{"id": "A1", "name": "Kofi Mensah", "Fuel": 1.0}, {"id": "A2", "name": "Yaw Asante", "Fuel": 1.0}],
        [{"id": "B1", "name": "Ama Mensah", "Fuel": 1.0}, {"id": "B2", "name": "Yaa Asante", "Fuel": 1.0}],
    )
    assert _linked_pairs(result) == set()
    assert result["name_match_suggestions"] == []
    assert result["only_in_file1"] == 2 and result["only_in_file2"] == 2


def test_borderline_name_is_suggested_not_linked():
    result = _name_audit(
        [{"id": "A1", "name": "Kojo Annan", "Fuel": 1.0}],
        [{"id": "B1", "name": "Kojo Anane", "Fuel": 1.0}],
    )
    assert _linked_pairs(result) == set()
    [suggestion] = result["name_match_suggestions"]
    assert (suggestion["file1_id"], suggestion["file2_id"]) == ("A1", "B1")
    assert "below the automatic-link threshold" in suggestion["not_linked_because"]


def test_matching_account_number_confirms_a_borderline_name():
    result = _name_audit(
        [
            {"id": "A1", "name": "Kojo Annan", "Account No": "0012345678", "Fuel": 1.0},
            {"id": "A9", "name": "Other Person", "Account No": "9988776655", "Fuel": 1.0},
        ],
        [
            {"id": "B1", "name": "Kojo Anane", "Account No": "12345678", "Fuel": 1.0},
            {"id": "B9", "name": "Someone Else", "Account No": "1122334455", "Fuel": 1.0},
        ],
    )
    assert _linked_pairs(result) == {("A1", "B1")}
    reason = result["mismatches_df"]["name_match_reason"].iloc[0]
    assert "same Account number" in reason


def test_different_account_number_blocks_a_similar_name():
    result = _name_audit(
        [
            {"id": "A1", "name": "Kwame Mensah", "Account No": "1111111111", "Fuel": 1.0},
            {"id": "A9", "name": "Other Person", "Account No": "9988776655", "Fuel": 1.0},
        ],
        [
            {"id": "B1", "name": "K. Mensah", "Account No": "2222222222", "Fuel": 1.0},
            {"id": "B9", "name": "Someone Else", "Account No": "1122334455", "Fuel": 1.0},
        ],
    )
    assert _linked_pairs(result) == set()
    [suggestion] = result["name_match_suggestions"]
    assert "different Account number" in suggestion["reason"]


def test_two_similar_candidates_are_ambiguous_and_not_linked():
    result = _name_audit(
        [{"id": "A1", "name": "Kwame Mensah", "Fuel": 1.0}],
        [{"id": "B1", "name": "K. Mensah", "Fuel": 1.0}, {"id": "B2", "name": "Kwame Mensa", "Fuel": 1.0}],
    )
    assert _linked_pairs(result) == set()
    assert {s["file2_id"] for s in result["name_match_suggestions"]} == {"B1", "B2"}
    assert all("more than one" in s["not_linked_because"] for s in result["name_match_suggestions"])


def test_review_issues_carry_name_link_confidence_and_suggestions():
    result = _name_audit(
        [{"id": "OLD-1", "name": "Rosemary Appiah", "Fuel": 500.0}, {"id": "A1", "name": "Kojo Annan", "Fuel": 1.0}],
        [{"id": "NEW-1", "name": "Rosemary Apiah", "Fuel": 650.0}, {"id": "B1", "name": "Kojo Anane", "Fuel": 1.0}],
    )
    issues = ReconciliationService._issue_rows_from_result(result, "May", "June", include_presence_issues=False)

    linked = [i for i in issues if i["employee_id"] == "NEW-1"]
    assert {i["field"] for i in linked} == {"Employee ID", "Fuel"}
    assert all(0.88 <= i["confidence"] < 1 for i in linked)
    id_issue = next(i for i in linked if i["field"] == "Employee ID")
    assert "'Rosemary Appiah' in May" in id_issue["explanation"]
    assert "similar name" in next(i for i in linked if i["field"] == "Fuel")["explanation"]

    [possible] = [i for i in issues if i["issue_type"] == "possible_name_match"]
    assert possible["old_value"] == "A1 - Kojo Annan"
    assert possible["new_value"] == "B1 - Kojo Anane"
    assert possible["confidence"] < 0.88


def test_one_cent_differences_are_within_a_one_cent_tolerance():
    # 1034.64 - 1034.63 is 0.0100000000002 in floating point; it must not beat a 0.01 tolerance.
    df1 = pd.DataFrame([
        {"id": "E1", "PF": 1034.63},
        {"id": "E2", "PF": 9207.34},
        {"id": "E3", "PF": 500.00},
    ])
    df2 = pd.DataFrame([
        {"id": "E1", "PF": 1034.64},
        {"id": "E2", "PF": 9207.36},
        {"id": "E3", "PF": 500.004},
    ])
    result = ComparisonService.compare_employee_data(
        df1, df2, id_col1="id", id_col2="id",
        column_mappings=[{"file1": "PF", "file2": "PF", "label": "PF", "type": "currency"}],
        normalize_ids=True, keep_digits=0, tolerance=0.01, match_unmatched_by_name=False,
    )
    mismatches = result["mismatches_df"]
    assert list(mismatches["employee_id"]) == ["E2"]
    assert mismatches.iloc[0]["difference"] == 0.02


def test_salary_comparison_uses_the_same_tolerance_rule():
    df1 = pd.DataFrame([{"id": "E1", "Basic": 1034.63}, {"id": "E2", "Basic": 2000.00}])
    df2 = pd.DataFrame([{"id": "E1", "Basic": 1034.64}, {"id": "E2", "Basic": 2000.02}])
    result = ComparisonService.compare_salaries(
        df1, df2, "id", "id", "Basic", "Basic", normalize_ids=True, keep_digits=0, tolerance=0.01,
    )
    assert result["with_differences"] == 1
    assert result["without_differences"] == 1


def test_account_numbers_read_as_floats_match_the_same_number_as_text():
    # A float column (any blank cell) turns 5511120000059541 into 5511120000059541.0.
    df1 = pd.DataFrame([
        {"id": "E1", "Account": 5511120000059541.0},
        {"id": "E2", "Account": 5511120000102851.0},
        {"id": "E3", "Account": None},
        {"id": "E4", "Account": "0012345.0"},
    ])
    df2 = pd.DataFrame([
        {"id": "E1", "Account": "5511120000059541"},
        {"id": "E2", "Account": "5511120002420341"},   # a different account
        {"id": "E3", "Account": "5511120000000001"},
        {"id": "E4", "Account": "0012345"},
    ])
    result = ComparisonService.compare_employee_data(
        df1, df2, id_col1="id", id_col2="id",
        column_mappings=[{"file1": "Account", "file2": "Account", "label": "Account", "type": "text"}],
        normalize_ids=True, keep_digits=0, tolerance=0.05, match_unmatched_by_name=False,
    )
    mismatches = result["mismatches_df"].set_index("employee_id")
    assert sorted(mismatches.index) == ["E2", "E3"]
    assert mismatches.loc["E2", "file1_value"] == "5511120000102851"   # shown without ".0"


def test_long_account_numbers_are_not_compared_as_floats():
    # 9007199254740993 and 9007199254740992 are equal as floats; as text they differ.
    assert ComparisonService._values_differ("9007199254740993", "9007199254740992", "text", 0.05)
    assert ComparisonService._plain_text(42.0) == "42"
    assert ComparisonService._plain_text("1.50") == "1.50"
    assert ComparisonService._plain_text("A-100.0") == "A-100.0"


def test_audit_lists_every_missing_employee_and_rows_without_ids():
    df1 = pd.DataFrame(
        [{"id": f"E{n}", "name": f"Person {n}", "Basic": 1000.0} for n in range(1, 21)]
        + [{"id": "OLD9", "name": "Ama Mensah", "Basic": 900.0}]
        + [{"id": None, "name": None, "Basic": None, "No.": 99}, {"id": None, "name": "Kofi Boat", "Basic": 500.0}]
    )
    df2 = pd.DataFrame([{"id": "E1", "name": "Person 1", "Basic": 1000.0}, {"id": "NEW9", "name": "Ama Mensah", "Basic": 900.0}])
    result = ComparisonService.compare_employee_data(
        df1, df2, id_col1="id", id_col2="id", column_mappings=[],
        name_col1="name", name_col2="name", normalize_ids=True, keep_digits=0, tolerance=0.05,
        match_unmatched_by_name=False,
    )
    # Every one of them, not a sample of 12, with their basic salary.
    assert len(result["only_in_file1_preview"]) == result["only_in_file1"] == 20
    assert result["only_in_file1_preview"][0]["basic_salary"] == 1000.0

    # Rows without an ID: spreadsheet row numbers, and blank rows told apart from real ones.
    rows = {r["row_number"]: r for r in result["missing_id_sample_file1"]}
    assert set(rows) == {23, 24}
    assert rows[23]["blank_row"] is True and rows[23]["preview"] == ["No.: 99"]
    assert rows[24]["blank_row"] is False and rows[24]["name"] == "Kofi Boat"
    assert result["missing_id_and_basic_count_file1"] == 1

    # The same name under two IDs is shown as a candidate, without being linked.
    pairs = result["id_mismatch_candidates"]
    assert [(p["file1_id"], p["file2_id"], p["confident"]) for p in pairs] == [("OLD9", "NEW9", True)]
    assert result["matched"] == 1
