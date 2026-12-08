"""Issue classification, allowance/deduction component comparison and breakdown tracing."""
import pytest

from app.services import payroll_components as P

EBITS = {
    "Staff ID": "30007", "Name": "Adom Esther", "SSNIT": "A057606230024", "Basic": 20692.63,
    "Non-tax Allow.": None, "Taxable Allow.": 9650, "Total Emoluments": 30342.63,
    "Tier 1 SSNIT Employee": 1138.09, "Tier 2 Occupational Pension Employee": None,
    "Tier 3 Provident Fund Employee": 1034.63, "Tax Relief": 66.67, "Taxable Salary": 28103.24,
    "Income Tax": 7034.62, "Loan": None, "Other Deductions": None, "Total Deductions": 9207.34,
    "Net Pay": 21135.29, "Tier 1 SSNIT Employer": 2690.04, "Tier 2 Occupational Pension Employer": 1034.63,
}
MAY_SAL = {
    "Staff No.": 30007, "Employee Name ": "Adom  Esther", "SSNIT No.                ": "A057606230024",
    "Rent  Allow.": 1000, "Utility Allow.": 600, "Meals  Allow.": 1350, "Entert. Allow.": 940.0,
    "Signing Allow.": 0.0, "Car/motor  Maint.": 1200.0, "Fuel": 3080.0, "Fuel Allow.": 4280,
    "Transportation": None, "Resp. Allow.": 1480.0, "Risk  Allow.": 0.0, "Total  Allowance": 9650,
    "SSF (5.5%)": 1138.09, "PF (5%)": 1034.63, "Tax  Relief": 66.67, "Total Allowable": 2239.39,
    "Taxable Income ": 28103.24, "Payable Tax ": 7034.64, "SSF 13% ": 2690.04, "P.F 7.5%": 1551.95,
    "Total Ded.": 9207.36, "Net Salary ": 21135.27, "Account #": 5511120000054151, 0.135: 2793.51,
    "2nd Tier 5%": 1034.63, "12.5% PF": 2586.58,
}


@pytest.mark.parametrize("field, category, expected", [
    ("Taxable Salary", "earnings", "salary_change"),        # "tax" inside "Taxable" is not a deduction
    ("Taxable Salary", None, "salary_change"),
    ("2nd Tier", "deductions", "statutory_deduction_change"),
    ("Provident Fund", "deductions", "non_statutory_deduction_change"),
    ("Total Deductions", "deductions", "deduction_change"),
    ("5.5% SSF", None, "statutory_deduction_change"),         # SSF is not an allowance
    ("PF (5%)", None, "non_statutory_deduction_change"),
    ("Taxable Allowance", "allowances", "allowance_change"),
    ("Rent  Allow.", None, "allowance_change"),
    ("Income Tax", None, "statutory_deduction_change"),
    ("Basic Salary", "earnings", "basic_salary_change"),
    ("Take Home", "earnings", "take_home_change"),
    ("ACCOUNT NUMBER", "other", "field_mismatch"),
])
def test_issue_types(field, category, expected):
    assert P.issue_type_for_field(field, category) == expected


def test_allowance_components_and_subtotal_detection():
    group = P.summarize_group(MAY_SAL, "allowances")
    columns = [c["column"] for c in group["components"]]
    assert "Rent  Allow." in columns and "Fuel" in columns
    fuel_allow = next(c for c in group["components"] if c["column"] == "Fuel Allow.")
    assert fuel_allow["is_subtotal"]                     # Car/motor + Fuel, not counted twice
    assert group["stated_total"]["column"] == "Total  Allowance"
    assert group["component_sum"] == 9650 and group["adds_up"] is True


def test_deductions_exclude_employer_contributions_tax_workings_and_ids():
    columns = [c["column"] for c in P.summarize_group(MAY_SAL, "deductions")["components"]]
    for excluded in ("SSF 13% ", "P.F 7.5%", "12.5% PF", "Tax  Relief", "Total Allowable", "SSNIT No.                "):
        assert excluded not in columns
    ebits = [c["column"] for c in P.summarize_group(EBITS, "deductions")["components"]]
    assert "Tier 1 SSNIT Employer" not in ebits and "SSNIT" not in ebits
    assert P.summarize_group(EBITS, "deductions")["adds_up"] is True


def test_compare_groups_pairs_deductions_with_different_names():
    deductions = P.compare_groups(EBITS, MAY_SAL)["deductions"]
    pairs = {(r["file1_column"], r["file2_column"]) for r in deductions["rows"]}
    assert ("Tier 1 SSNIT Employee", "SSF (5.5%)") in pairs
    assert ("Tier 3 Provident Fund Employee", "PF (5%)") in pairs
    assert ("Income Tax", "Payable Tax ") in pairs
    assert deductions["total_difference"] == pytest.approx(0.02)


def test_known_pairs_take_priority_over_names():
    rows = P.compare_groups(EBITS, MAY_SAL, known_pairs=[("Tier 2 Occupational Pension Employee", "2nd Tier 5%")])["deductions"]["rows"]
    assert any(r["file1_column"] == "Tier 2 Occupational Pension Employee" and r["file2_column"] == "2nd Tier 5%" for r in rows)


BREAKDOWN = {
    "Staff ID": "30007", "Rent Allowance": 1000, "Utility Allowance": 600, "Meals Allowance": 1350,
    "Entertainment Allowance": 940, "Car Maintenance": 1200, "Fuel": 3080, "Responsibility Allowance": 1480,
    "Staff Loan": 200, "Income Tax": 300,
}


def test_trace_points_to_the_item_that_differs_in_file2():
    file1 = {"Staff ID": "30007", "Taxable Allow.": 9650, "Loan": 200, "Income Tax": 300, "Total Deductions": 500}
    file2 = dict(MAY_SAL, **{"Fuel": 2680.0, "Fuel Allow.": 3880, "Total  Allowance": 9250})
    trace = P.trace_breakdown(BREAKDOWN, file1, file2, "EBITS", "MAY SAL")
    allowances = trace["allowances"]
    assert allowances["agrees_with_file1"] is True
    assert any(f.startswith("Fuel: 3,080.00 in the breakdown vs 2,680.00 in MAY SAL") for f in allowances["findings"])
    assert any("account for the whole 400.00" in f for f in allowances["findings"])


def test_trace_says_when_the_difference_is_inside_file1():
    file1 = {"Staff ID": "30007", "Taxable Allow.": 10050}
    trace = P.trace_breakdown(BREAKDOWN, file1, MAY_SAL, "EBITS", "MAY SAL")
    assert trace["allowances"]["agrees_with_file1"] is False
    assert "400.00 more than its breakdown" in trace["allowances"]["findings"][0]


def test_trace_without_a_breakdown_row():
    assert P.trace_breakdown(None, EBITS, MAY_SAL, "EBITS", "MAY SAL") == {"found": False}


def test_breakdown_with_plain_item_names_and_a_bare_total_column():
    """Layout of a real allowance breakdown: no "Allowance" in the names, a plain Total column."""
    row = {"Staff ID": "CF375", "Name": "Christiana Tawiah", "Entertainment": None, "Fuel": 1540.0,
           "Car Maintenance": None, "Rent": 700.0, "Utility": 350.0, "Meals": 800.0, "Total": 3390.0}
    group = P.summarize_group(row, "allowances")
    assert {c["column"] for c in group["components"]} == {"Entertainment", "Fuel", "Car Maintenance", "Rent", "Utility", "Meals"}
    assert group["stated_total"]["column"] == "Total" and group["adds_up"] is True
    assert P.summarize_group(row, "deductions")["components"] == []


@pytest.mark.parametrize("difference, tolerance, expected", [
    (1034.64 - 1034.63, 0.01, False),   # 0.0100000000002 in floating point
    (0.02, 0.01, True),
    (-0.02, 0.01, True),
    (0.004, 0.0, False),                # less than a cent rounds away
    (0.01, 0.0, True),
    (0.05, 0.05, False),
    (None, 0.01, False),
])
def test_exceeds_tolerance_counts_whole_cents(difference, tolerance, expected):
    assert P.exceeds_tolerance(difference, tolerance) is expected


def test_component_checks_follow_the_given_tolerance():
    file1 = {"Staff ID": "E1", "Rent Allow.": 1000.00, "Fuel": 500.03, "Total Allowance": 1500.00}
    file2 = {"Staff ID": "E1", "Rent Allow.": 1000.00, "Fuel": 500.00, "Total Allowance": 1500.00}
    breakdown = {"Staff ID": "E1", "Rent": 1000.00, "Fuel": 500.03}

    strict = P.compare_groups(file1, file2, tolerance=0.01)["allowances"]
    assert strict["file1"]["adds_up"] is False      # 1500.03 vs 1500.00
    assert [r["differs"] for r in strict["rows"] if r["file1_column"] == "Fuel"] == [True]

    loose = P.compare_groups(file1, file2, tolerance=0.05)["allowances"]
    assert loose["file1"]["adds_up"] is True
    assert [r["differs"] for r in loose["rows"] if r["file1_column"] == "Fuel"] == [False]
    assert loose["total_differs"] is False

    strict_trace = P.trace_breakdown(breakdown, file1, file2, "EBITS", "MAY SAL", tolerance=0.01)["allowances"]
    assert any(f.startswith("Fuel:") for f in strict_trace["findings"])
    loose_trace = P.trace_breakdown(breakdown, file1, file2, "EBITS", "MAY SAL", tolerance=0.05)["allowances"]
    assert loose_trace["agrees_with_file1"] is True
    assert not any(f.startswith("Fuel:") for f in loose_trace["findings"])
