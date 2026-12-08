"""Issue classification by column name and category."""
import pytest

from app.services import payroll_components as P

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
