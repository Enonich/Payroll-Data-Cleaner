"""
Payroll vocabulary used to classify differences by column.

Payroll exports name the same things differently ("Rent  Allow.", "Tier 1 SSNIT Employee",
"SSF (5.5%)"), so everything here works on normalized words and whole-word tokens: "tax" must
not match "Taxable Salary", and "allow" must not match "Total Allowable".
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

# ─── Vocabulary ──────────────────────────────────────────────────────────────

ALLOWANCE_TOKENS = (
    "allowance", "allowances", "allow", "alloc", "rent", "housing", "utility", "utilities",
    "meal", "meals", "entertainment", "entert", "signing", "car", "motor", "maint",
    "maintenance", "fuel", "transport", "transportation", "resp", "responsibility", "risk",
    "overtime", "acting", "hardship", "uniform", "clothing", "medical", "lunch",
)
STATUTORY_DEDUCTION_TOKENS = (
    "ssf", "ssnit", "tier 1", "tier 2", "1st tier", "2nd tier", "first tier", "second tier",
    "income tax", "paye", "payable tax", "occupational pension",
)
NON_STATUTORY_DEDUCTION_TOKENS = (
    "provident", "pf", "p f", "tier 3", "3rd tier", "third tier", "loan", "loans", "welfare",
    "union", "dues", "insurance", "advance", "savings", "credit union", "staff loan",
)
GENERAL_DEDUCTION_TOKENS = ("deduction", "deductions", "ded", "tax", "levy", "other deductions")
EARNING_TOKENS = ("salary", "gross", "pay", "emolument", "emoluments", "income", "basic", "wage", "wages")
TOTAL_TOKENS = ("total",)
# Employer-side contributions are payroll costs, not deductions from the employee's pay.
EMPLOYER_TOKENS = ("employer", "13", "13 5", "0 135", "12 5", "7 5")
# Columns used to work out tax, not amounts paid or deducted.
TAX_WORKING_TOKENS = ("relief", "allowable", "taxable income", "taxable salary", "taxable pay")
# Identity details that happen to contain payroll words ("SSNIT No.", "SSNIT NAMES").
IDENTITY_TOKENS = ("id", "no", "number", "numbers", "name", "names", "account", "acct", "card", "nia", "date", "bank")

COMPONENT_GROUPS = ("allowances", "deductions")
MONEY_TOLERANCE = 0.01


def norm_words(value: Any) -> str:
    """'Rent  Allow.' -> 'rent allow'; 'SSF (5.5%)' -> 'ssf 5 5'."""
    text = re.sub(r"[^a-z0-9]+", " ", str(value if value is not None else "").lower())
    return re.sub(r"\s+", " ", text).strip()


def has_token(words: str, tokens: Iterable[str]) -> bool:
    return any(re.search(rf"(?<![a-z0-9]){re.escape(token)}(?![a-z0-9])", words) for token in tokens)


# ─── Issue classification ───────────────────────────────────────────────────

def issue_type_for_field(field: Any, category: Any = None) -> str:
    """Issue type for a differing payroll field.

    The category chosen for the mapping wins where it is specific; keywords decide the rest.
    Earnings are checked before deductions so "Taxable Salary" is not read as a tax."""
    words = norm_words(field)
    cat = str(category or "").strip().lower()

    if has_token(words, ("rank", "grade", "level")):
        return "rank_change"
    if has_token(words, ("branch", "location", "office")):
        return "branch_change"
    if has_token(words, ("take home", "takehome", "net pay", "net salary")):
        return "take_home_change"
    if has_token(words, ("basic", "monthly salary", "basic pay")):
        return "basic_salary_change"
    if has_token(words, ("annual", "yearly")):
        return "annual_salary_change"

    if cat == "allowances":
        return "allowance_change"
    if cat == "statutory_deductions":
        return "statutory_deduction_change"
    if cat == "non_statutory_deductions":
        return "non_statutory_deduction_change"
    if cat == "deductions":
        return _deduction_type(words)

    if has_token(words, ALLOWANCE_TOKENS) and not has_token(words, ("allowable",)):
        return "allowance_change"
    if has_token(words, STATUTORY_DEDUCTION_TOKENS + NON_STATUTORY_DEDUCTION_TOKENS + GENERAL_DEDUCTION_TOKENS):
        return _deduction_type(words)
    if cat == "earnings" or has_token(words, EARNING_TOKENS):
        return "salary_change"
    return "field_mismatch"


def _deduction_type(words: str) -> str:
    if has_token(words, STATUTORY_DEDUCTION_TOKENS):
        return "statutory_deduction_change"
    if has_token(words, NON_STATUTORY_DEDUCTION_TOKENS):
        return "non_statutory_deduction_change"
    return "deduction_change"
