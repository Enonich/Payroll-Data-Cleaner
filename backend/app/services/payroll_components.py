"""
Payroll vocabulary shared by issue classification, component comparison and breakdown tracing.

Payroll exports name the same things differently ("Rent  Allow.", "Tier 1 SSNIT Employee",
"SSF (5.5%)"), so everything here works on normalized words and whole-word tokens: "tax" must
not match "Taxable Salary", and "allow" must not match "Total Allowable".
"""
from __future__ import annotations

import math
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from rapidfuzz import fuzz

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


def exceeds_tolerance(difference: Optional[float], tolerance: float = MONEY_TOLERANCE) -> bool:
    """True when an amount difference is larger than the tolerance.

    Differences are counted in whole cents first: in floating point 1034.64 - 1034.63 is
    0.0100000000002, which would otherwise count as more than a 0.01 tolerance. A difference
    equal to the tolerance is not flagged."""
    if difference is None:
        return False
    return abs(round(difference, 2)) > max(0.0, tolerance) + 1e-9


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


# ─── Column roles for component comparison ──────────────────────────────────

def column_role(column: Any, definitions: Optional[Dict[str, str]] = None) -> Tuple[Optional[str], bool]:
    """(group, is_total) for a column, where group is 'allowances', 'deductions' or None.

    None means the column is not an employee allowance or deduction: identity details,
    earnings, employer contributions or tax workings."""
    words = norm_words(column)
    if not words:
        return None, False
    is_total = has_token(words, TOTAL_TOKENS)

    if has_token(words, IDENTITY_TOKENS):
        return None, False
    if has_token(words, EMPLOYER_TOKENS) and not has_token(words, ("employee",)):
        return None, False
    if has_token(words, TAX_WORKING_TOKENS):
        return None, False

    defined = (definitions or {}).get(words)
    if defined in COMPONENT_GROUPS:
        return defined, is_total
    if defined in ("statutory_deductions", "non_statutory_deductions"):
        return "deductions", is_total

    if has_token(words, ALLOWANCE_TOKENS) and not has_token(words, ("allowable",)):
        return "allowances", is_total
    if has_token(words, STATUTORY_DEDUCTION_TOKENS + NON_STATUTORY_DEDUCTION_TOKENS + GENERAL_DEDUCTION_TOKENS):
        return "deductions", is_total
    return None, False


def definitions_lookup() -> Dict[str, str]:
    """Normalized alias -> category from column_definitions.json (the user's own labels)."""
    try:
        from app.services.column_definition_service import get_catalog
    except Exception:
        return {}
    lookup: Dict[str, str] = {}
    for entry in get_catalog():
        category = str(entry.get("category") or "").lower()
        for alias in [entry.get("label"), *(entry.get("aliases") or [])]:
            key = norm_words(alias)
            if key:
                lookup.setdefault(key, category)
    return lookup


def to_amount(value: Any) -> Optional[float]:
    """Parse a payroll amount; blank means no amount (None), not zero."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return None if (isinstance(value, float) and (math.isnan(value) or math.isinf(value))) else float(value)
    text = str(value).strip().replace(",", "")
    if not text or text.lower() in ("nan", "none", "-", "null"):
        return None
    negative = text.startswith("(") and text.endswith(")")
    text = text.strip("()")
    try:
        number = float(text)
    except ValueError:
        return None
    return -number if negative else number


def summarize_group(
    row: Optional[Dict[str, Any]],
    group: str,
    definitions: Optional[Dict[str, str]] = None,
    tolerance: float = MONEY_TOLERANCE,
) -> Dict[str, Any]:
    """Components of one group (allowances or deductions) in one employee row.

    Returns the components, the stated total column if there is one, and the sum of the
    components. A component equal to the sum of others (e.g. "Fuel Allow." = Car + Fuel) is
    marked as a subtotal and left out of the sum, so it is not counted twice."""
    components: List[Dict[str, Any]] = []
    totals: List[Dict[str, Any]] = []
    for column, value in (row or {}).items():
        role, is_total = column_role(column, definitions)
        if role != group:
            continue
        amount = to_amount(value)
        if amount is None and value is not None and str(value).strip() and str(value).strip().lower() != "nan":
            continue  # text such as an SSNIT number, not an amount
        entry = {"column": str(column), "value": amount}
        (totals if is_total else components).append(entry)

    if not totals and components:
        # A breakdown file often has a plain "Total" column. It is this group's total when the
        # row has no items of the other group.
        other = "deductions" if group == "allowances" else "allowances"
        has_other = any(column_role(c, definitions)[0] == other for c in (row or {}))
        if not has_other:
            for column, value in (row or {}).items():
                if norm_words(column) in ("total", "grand total", "total amount"):
                    totals.append({"column": str(column), "value": to_amount(value)})
                    break

    stated_total = totals[0] if totals else None
    amounts = [c["value"] or 0.0 for c in components]
    component_sum = round(sum(amounts), 2)
    subtotal_columns: List[str] = []
    if stated_total and stated_total["value"] is not None and exceeds_tolerance(component_sum - stated_total["value"], tolerance):
        # One column can be a subtotal or a repeat of others; find the one whose removal makes
        # the rest add up. Repeats usually sit further right, so look from the right.
        for comp in reversed(components):
            if comp["value"] and not exceeds_tolerance((component_sum - comp["value"]) - stated_total["value"], tolerance):
                subtotal_columns.append(comp["column"])
                break
    for comp in components:
        comp["is_subtotal"] = comp["column"] in subtotal_columns
    counted_sum = round(sum((c["value"] or 0.0) for c in components if not c["is_subtotal"]), 2)

    total_value = stated_total["value"] if stated_total else None
    effective_total = total_value if total_value is not None else (counted_sum if components else None)
    return {
        "components": components,
        "stated_total": stated_total,
        "component_sum": counted_sum,
        "total": effective_total,
        "adds_up": None if total_value is None else not exceeds_tolerance(counted_sum - total_value, tolerance),
    }


# ─── Pairing components across files ────────────────────────────────────────

_ALIASES = {"allow": "allowance", "alloc": "allowance", "allowances": "allowance", "ded": "deduction",
            "deductions": "deduction", "maint": "maintenance", "entert": "entertainment",
            "resp": "responsibility", "transport": "transportation"}


# Different names for the same deduction, most specific first.
_CONCEPTS = (
    ("tier 3", "provident"), ("3rd tier", "provident"), ("provident fund", "provident"), ("p f", "provident"), ("pf", "provident"),
    ("tier 2", "tier2"), ("2nd tier", "tier2"), ("occupational pension", "tier2"),
    ("tier 1", "ssf"), ("ssnit", "ssf"), ("ssf", "ssf"),
    ("income tax", "incometax"), ("payable tax", "incometax"), ("paye", "incometax"),
)


def _pair_key(column: str) -> str:
    words = norm_words(column)
    for phrase, concept in _CONCEPTS:
        if has_token(words, (phrase,)):
            return concept
    tokens = [_ALIASES.get(w, w) for w in words.split() if not w.isdigit() and w not in ("employee", "staff")]
    return " ".join(w for w in tokens if w != "allowance") or " ".join(tokens)


def pair_components(
    left: List[Dict[str, Any]],
    right: List[Dict[str, Any]],
    known_pairs: Optional[List[Tuple[str, str]]] = None,
    threshold: int = 85,
) -> List[Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]]:
    """Line up components of two files: mapped column pairs first, then similar names.
    Unpaired components appear with None on the other side."""
    pairs: List[Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = []
    used_left, used_right = set(), set()
    by_left = {c["column"]: c for c in left}
    by_right = {c["column"]: c for c in right}
    for col1, col2 in known_pairs or []:
        if col1 in by_left and col2 in by_right and col1 not in used_left and col2 not in used_right:
            pairs.append((by_left[col1], by_right[col2]))
            used_left.add(col1)
            used_right.add(col2)

    candidates = []
    for a in left:
        if a["column"] in used_left:
            continue
        for b in right:
            if b["column"] in used_right:
                continue
            score = fuzz.token_set_ratio(_pair_key(a["column"]), _pair_key(b["column"]))
            if score >= threshold:
                candidates.append((score, a["column"], b["column"]))
    for score, col1, col2 in sorted(candidates, key=lambda c: -c[0]):
        if col1 in used_left or col2 in used_right:
            continue
        pairs.append((by_left[col1], by_right[col2]))
        used_left.add(col1)
        used_right.add(col2)

    pairs.extend((a, None) for a in left if a["column"] not in used_left)
    pairs.extend((None, b) for b in right if b["column"] not in used_right)
    return pairs


def compare_groups(
    file1_row: Optional[Dict[str, Any]],
    file2_row: Optional[Dict[str, Any]],
    known_pairs: Optional[List[Tuple[str, str]]] = None,
    definitions: Optional[Dict[str, str]] = None,
    tolerance: float = MONEY_TOLERANCE,
) -> Dict[str, Any]:
    """Allowance and deduction components of one employee, side by side across both files."""
    result: Dict[str, Any] = {}
    for group in COMPONENT_GROUPS:
        g1 = summarize_group(file1_row, group, definitions, tolerance)
        g2 = summarize_group(file2_row, group, definitions, tolerance)
        rows = []
        for a, b in pair_components(g1["components"], g2["components"], known_pairs):
            v1 = a["value"] if a else None
            v2 = b["value"] if b else None
            diff = None
            if a and b:
                diff = round((v2 or 0.0) - (v1 or 0.0), 2)
            rows.append({
                "file1_column": a["column"] if a else None,
                "file2_column": b["column"] if b else None,
                "file1_value": v1,
                "file2_value": v2,
                "difference": diff,
                "differs": exceeds_tolerance(diff, tolerance),
                "is_subtotal": bool((a and a.get("is_subtotal")) or (b and b.get("is_subtotal"))),
            })
        total_diff = None
        if g1["total"] is not None and g2["total"] is not None:
            total_diff = round(g2["total"] - g1["total"], 2)
        result[group] = {
            "rows": rows,
            "file1": {k: g1[k] for k in ("stated_total", "component_sum", "total", "adds_up")},
            "file2": {k: g2[k] for k in ("stated_total", "component_sum", "total", "adds_up")},
            "total_difference": total_diff,
            "total_differs": exceeds_tolerance(total_diff, tolerance),
        }
    return result


# ─── Breakdown tracing ──────────────────────────────────────────────────────

def _money(value: Optional[float]) -> str:
    return "blank" if value is None else f"{value:,.2f}"


def trace_breakdown(
    breakdown_row: Optional[Dict[str, Any]],
    file1_row: Optional[Dict[str, Any]],
    file2_row: Optional[Dict[str, Any]],
    file1_label: str,
    file2_label: str,
    definitions: Optional[Dict[str, str]] = None,
    tolerance: float = MONEY_TOLERANCE,
) -> Dict[str, Any]:
    """Use a breakdown of File 1's allowances and deductions to locate a difference.

    For each group: does the breakdown add up to File 1's total (if not, the difference is
    inside File 1 itself)? Then compare the breakdown item by item with File 2's columns and
    point to the items whose differences account for the gap between the two files."""
    if not breakdown_row:
        return {"found": False}

    out: Dict[str, Any] = {"found": True}
    for group in COMPONENT_GROUPS:
        bd = summarize_group(breakdown_row, group, definitions, tolerance)
        g1 = summarize_group(file1_row, group, definitions, tolerance)
        g2 = summarize_group(file2_row, group, definitions, tolerance)
        noun = "allowances" if group == "allowances" else "deductions"
        findings: List[str] = []
        items = []

        bd_total = bd["component_sum"] if bd["components"] else bd["total"]
        if bd_total is None:
            out[group] = {"items": [], "findings": [f"The breakdown has no {noun} for this employee."],
                          "breakdown_total": None, "file1_total": g1["total"], "file2_total": g2["total"]}
            continue

        agrees_with_file1 = g1["total"] is not None and not exceeds_tolerance(bd_total - g1["total"], tolerance)
        if g1["total"] is None:
            findings.append(f"{file1_label} has no {noun} total to check the breakdown against.")
        elif agrees_with_file1:
            findings.append(f"The breakdown adds up to {file1_label}'s {noun} total ({_money(g1['total'])}).")
        else:
            gap = round(g1["total"] - bd_total, 2)
            findings.append(
                f"{file1_label}'s {noun} total ({_money(g1['total'])}) is {_money(abs(gap))} "
                f"{'more' if gap > 0 else 'less'} than its breakdown ({_money(bd_total)}): "
                f"the difference is inside {file1_label}."
            )

        explained = 0.0
        for b_item, f2_item in pair_components(bd["components"], g2["components"]):
            bv = b_item["value"] if b_item else None
            fv = f2_item["value"] if f2_item else None
            diff = round((fv or 0.0) - (bv or 0.0), 2)
            subtotal = bool(f2_item and f2_item.get("is_subtotal"))
            items.append({
                "breakdown_column": b_item["column"] if b_item else None,
                "file2_column": f2_item["column"] if f2_item else None,
                "breakdown_value": bv,
                "file2_value": fv,
                "difference": diff,
                "differs": exceeds_tolerance(diff, tolerance),
                "is_subtotal": subtotal,
            })
            if exceeds_tolerance(diff, tolerance) and not subtotal:
                explained += diff

        movers = sorted(
            (i for i in items if i["differs"] and not i["is_subtotal"]),
            key=lambda i: -abs(i["difference"]),
        )
        gap_between_files = None
        if g2["total"] is not None:
            gap_between_files = round(g2["total"] - bd_total, 2)
        for item in movers[:6]:
            name = item["breakdown_column"] or item["file2_column"]
            if item["breakdown_column"] and not item["file2_column"]:
                findings.append(f"{name}: {_money(item['breakdown_value'])} in the breakdown, but no matching column in {file2_label}.")
            elif item["file2_column"] and not item["breakdown_column"]:
                findings.append(f"{name}: {_money(item['file2_value'])} in {file2_label}, but not in the breakdown.")
            else:
                findings.append(
                    f"{name}: {_money(item['breakdown_value'])} in the breakdown vs {_money(item['file2_value'])} "
                    f"in {file2_label} ({'+' if item['difference'] > 0 else ''}{_money(item['difference'])})."
                )
        if gap_between_files is not None and exceeds_tolerance(gap_between_files, tolerance):
            if movers and not exceeds_tolerance(round(explained, 2) - gap_between_files, tolerance):
                findings.append(
                    f"These items account for the whole {_money(abs(gap_between_files))} difference "
                    f"between the breakdown and {file2_label}'s {noun}."
                )
            elif movers:
                findings.append(
                    f"These items explain {_money(abs(explained))} of the {_money(abs(gap_between_files))} difference; "
                    f"the rest is in items that could not be matched by name."
                )
        elif gap_between_files is not None:
            findings.append(f"The breakdown also agrees with {file2_label}'s {noun} total.")

        out[group] = {
            "items": items,
            "findings": findings,
            "breakdown_total": bd_total,
            "file1_total": g1["total"],
            "file2_total": g2["total"],
            "agrees_with_file1": agrees_with_file1 if g1["total"] is not None else None,
        }
    return out
