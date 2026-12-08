"""
Comparison service - handles payroll file comparisons
Extracted and generalized from the payroll comparison notebooks
"""
import math
import re
import unicodedata
from typing import Dict, List, Optional, Tuple, Any
import pandas as pd
import numpy as np
from rapidfuzz import fuzz as rapidfuzz_fuzz, process as rapidfuzz_process
from app.services.cleaning_service import DataCleaningService
from app.services.column_definition_service import get_catalog
from app.services.payroll_components import exceeds_tolerance


class ComparisonService:
    """Service for comparing payroll data between files"""

    @staticmethod
    def _column_match_score(col1: str, col2: str) -> int:
        def tokens(value: str) -> set:
            normalized = ''.join(ch.lower() if ch.isalnum() else ' ' for ch in str(value))
            return {token for token in normalized.split() if token}

        tokens1 = tokens(col1)
        tokens2 = tokens(col2)
        joined1 = ''.join(tokens1)
        joined2 = ''.join(tokens2)
        score = 0

        if joined1 == joined2:
            score += 40
        if tokens1 & tokens2:
            score += 20 * len(tokens1 & tokens2)

        preferred_groups = [
            {'account', 'acct', 'accountno', 'accountnumber', 'number', 'no'},
            {'ssnit', 'ssf', 'social', 'security'},
            {'staff', 'employee', 'emp', 'id'},
            {'tin', 'tax'},
        ]
        for group in preferred_groups:
            if tokens1 & group and tokens2 & group:
                score += 30

        return score

    @classmethod
    def _valid_normalized_ids(cls, df: pd.DataFrame, column: str,
                              normalize_ids: bool, keep_digits: int) -> set:
        if df is None or column not in df.columns:
            return set()
        ids = set(cls._normalized_id_series(df[column], normalize_ids, keep_digits))
        ids.discard('')
        return ids

    @staticmethod
    def _keep_digits_for_pair(col1: str, col2: str, requested_keep_digits: int) -> int:
        joined = f"{col1} {col2}".lower()
        if any(token in joined for token in ("account", "acct", "ssnit", "ssf", "tin")):
            return 0
        return requested_keep_digits

    @classmethod
    def resolve_matching_columns(cls, df1: pd.DataFrame, df2: pd.DataFrame,
                                 requested_id_col1: str, requested_id_col2: str,
                                 normalize_ids: bool = True,
                                 keep_digits: int = 5) -> Dict[str, Any]:
        """
        Use the requested ID columns when they produce matches; otherwise pick the
        best overlapping identifier-like columns, such as Account Number or SSNIT.
        """
        requested_pair_keep_digits = cls._keep_digits_for_pair(
            requested_id_col1,
            requested_id_col2,
            keep_digits,
        )
        requested_ids1 = cls._valid_normalized_ids(df1, requested_id_col1, normalize_ids, requested_pair_keep_digits)
        requested_ids2 = cls._valid_normalized_ids(df2, requested_id_col2, normalize_ids, requested_pair_keep_digits)
        requested_overlap = len(requested_ids1 & requested_ids2)

        best = {
            'id_col1': requested_id_col1,
            'id_col2': requested_id_col2,
            'valid_ids_file1': len(requested_ids1),
            'valid_ids_file2': len(requested_ids2),
            'overlap': requested_overlap,
            'auto_selected': False,
            'requested_id_col1': requested_id_col1,
            'requested_id_col2': requested_id_col2,
            'keep_digits': requested_pair_keep_digits,
        }

        # Respect the user's ID column choice whenever it produces any overlap.
        if requested_overlap > 0:
            return best

        candidate_terms = ('id', 'staff', 'employee', 'emp', 'account', 'acct', 'ssnit', 'ssf', 'tin')
        cols1 = [c for c in df1.columns if any(term in str(c).lower() for term in candidate_terms)]
        cols2 = [c for c in df2.columns if any(term in str(c).lower() for term in candidate_terms)]

        for col1 in cols1:
            pair_keep_digits = cls._keep_digits_for_pair(col1, "", keep_digits)
            ids1 = cls._valid_normalized_ids(df1, col1, normalize_ids, pair_keep_digits)
            if not ids1:
                continue
            for col2 in cols2:
                pair_keep_digits = cls._keep_digits_for_pair(col1, col2, keep_digits)
                ids1 = cls._valid_normalized_ids(df1, col1, normalize_ids, pair_keep_digits)
                ids2 = cls._valid_normalized_ids(df2, col2, normalize_ids, pair_keep_digits)
                if not ids2:
                    continue
                overlap = len(ids1 & ids2)
                if overlap == 0:
                    continue
                score = (overlap * 1000) + cls._column_match_score(col1, col2)
                best_score = (best['overlap'] * 1000) + cls._column_match_score(best['id_col1'], best['id_col2'])
                if score > best_score:
                    best.update({
                        'id_col1': col1,
                        'id_col2': col2,
                        'valid_ids_file1': len(ids1),
                        'valid_ids_file2': len(ids2),
                        'overlap': overlap,
                        'auto_selected': col1 != requested_id_col1 or col2 != requested_id_col2,
                        'keep_digits': pair_keep_digits,
                    })

        return best

    @staticmethod
    def _normalize_matching_id(value: Any, normalize_ids: bool, keep_digits: int) -> str:
        cleaned = DataCleaningService.normalize_staff_id(value)
        if not cleaned:
            return ''

        if not normalize_ids:
            return cleaned

        normalized = ''.join(ch for ch in cleaned.upper() if ch.isalnum())
        if not normalized:
            return ''
        return normalized

    @staticmethod
    def _json_safe_scalar(value: Any) -> Any:
        if value is None:
            return None
        if isinstance(value, float):
            return None if (math.isnan(value) or math.isinf(value)) else value
        if isinstance(value, np.generic):
            val = value.item()
            if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
                return None
            return val
        try:
            if pd.isna(value):
                return None
        except Exception:
            pass
        return value

    @classmethod
    def _json_safe_dataframe(cls, df: pd.DataFrame) -> pd.DataFrame:
        if df is None or len(df) == 0:
            return df
        if hasattr(df, 'map'):
            safe_df = df.map(cls._json_safe_scalar)
        else:
            safe_df = df.applymap(cls._json_safe_scalar)
        return safe_df.astype(object).where(pd.notna(safe_df), None)

    @staticmethod
    def _safe_float(value: Any) -> Optional[float]:
        if value is None:
            return None
        try:
            result = float(value)
        except (TypeError, ValueError):
            return None
        if math.isnan(result) or math.isinf(result):
            return None
        return result

    # Lists shown on the page are capped so a broken file cannot produce a huge response.
    PAGE_LIST_LIMIT = 5000

    @staticmethod
    def _sample_presence_rows(df: pd.DataFrame, id_col: str, name_col: Optional[str] = None,
                              limit: int = 12, basic_col: Optional[str] = None) -> List[Dict[str, Any]]:
        if df is None or len(df) == 0 or id_col not in df.columns:
            return []

        sample = []
        subset_cols = [id_col]
        if name_col and name_col in df.columns and name_col not in subset_cols:
            subset_cols.append(name_col)
        if basic_col and basic_col in df.columns and basic_col not in subset_cols:
            subset_cols.append(basic_col)

        for _, row in df[subset_cols].head(limit).iterrows():
            item = {
                'employee_id': ComparisonService._json_safe_scalar(row.get(id_col)),
            }
            if name_col and name_col in subset_cols:
                item['employee_name'] = ComparisonService._json_safe_scalar(row.get(name_col))
            if basic_col and basic_col in subset_cols:
                item['basic_salary'] = ComparisonService._json_safe_scalar(row.get(basic_col))
            sample.append(item)
        return sample

    @classmethod
    def _row_summary(cls, row: pd.Series, skip: set) -> Tuple[int, List[str]]:
        """How many cells of a row hold something other than blank or zero, and a short preview
        of them, so a reviewer can tell an empty template row from a real employee."""
        filled = []
        for column, value in row.items():
            if column in skip or cls._is_blank_or_zero(value):
                continue
            filled.append(f"{str(column).strip()}: {cls._plain_text(value)}")
        return len(filled), filled[:3]

    @staticmethod
    def _sample_missing_id_rows(df: pd.DataFrame, id_col: str,
                                name_col: Optional[str] = None,
                                limit: int = 15,
                                skip_columns: Optional[set] = None) -> List[Dict[str, Any]]:
        """Rows that have a missing or invalid Staff ID, with their spreadsheet row number and
        enough of their content to recognise them. A row with no name and at most one filled
        cell (usually a running row number) is marked as a blank row."""
        if df is None or len(df) == 0:
            return []
        skip = {id_col, name_col} | set(skip_columns or ())
        sample = []
        for index, row in df.head(limit).iterrows():
            name = ComparisonService._json_safe_scalar(row.get(name_col)) if name_col and name_col in df.columns else None
            filled_count, preview = ComparisonService._row_summary(row, skip)
            has_name = not ComparisonService._is_blank_or_zero(name)
            sample.append({
                'row_number': int(index) + 2 if isinstance(index, (int, np.integer)) else None,
                'raw_id_value': ComparisonService._json_safe_scalar(row.get(id_col)),
                'name': name if has_name else None,
                'filled_cells': filled_count,
                'preview': preview,
                'blank_row': not has_name and filled_count <= 1,
            })
        return sample

    @classmethod
    def _id_mismatch_candidates(
        cls,
        df1: pd.DataFrame,
        df2: pd.DataFrame,
        merge_col: str,
        name_col1: Optional[str],
        name_col2: Optional[str],
        id_col1: str,
        id_col2: str,
    ) -> List[Dict[str, Any]]:
        """Employees in only one file who look like the same person under a different ID.

        Runs the name matcher on copies, so nothing is linked: the audit stays ID-only and
        the pairs are shown for a reviewer, who can then run the audit with name matching."""
        copy1, copy2 = df1.copy(), df2.copy()
        links, suggestions = cls._match_unmatched_ids_by_name(
            copy1, copy2, merge_col, name_col1, name_col2, id_col1, id_col2
        )
        pairs: List[Dict[str, Any]] = []
        for synthetic_id, link in links.items():
            rows1 = copy1[copy1[merge_col] == synthetic_id]
            rows2 = copy2[copy2[merge_col] == synthetic_id]
            if len(rows1) != 1 or len(rows2) != 1:
                continue
            pairs.append({
                'file1_id': cls._json_safe_scalar(rows1.iloc[0][id_col1]),
                'file2_id': cls._json_safe_scalar(rows2.iloc[0][id_col2]),
                'file1_name': cls._json_safe_scalar(rows1.iloc[0][name_col1]),
                'file2_name': cls._json_safe_scalar(rows2.iloc[0][name_col2]),
                'score': link.get('score'),
                'reason': link.get('reason'),
                'confident': True,
            })
        pairs.extend(dict(suggestion, confident=False) for suggestion in suggestions)
        return pairs

    @staticmethod
    def _build_employee_data_analytics(mismatches_df: pd.DataFrame,
                                       matched: int,
                                       column_mappings: List[Dict[str, str]]) -> Dict[str, Any]:
        matched_count = int(matched)
        total_fields_compared = len(column_mappings)
        numeric_fields = [m for m in column_mappings if m.get('type') in ('currency', 'number', 'numeric')]
        text_fields = [m for m in column_mappings if m.get('type') not in ('currency', 'number', 'numeric')]

        if mismatches_df is None or len(mismatches_df) == 0:
            return {
                'matched_rate': 0 if matched_count == 0 else 1,
                'field_summary': [],
                'largest_variance_field': None,
                'total_abs_difference': 0,
                'numeric_fields_compared': len(numeric_fields),
                'text_fields_compared': len(text_fields),
                'total_fields_compared': total_fields_compared,
            }

        group = mismatches_df.groupby('field', dropna=False)
        field_summary = []
        for field, field_df in group:
            affected_employees = int(field_df['employee_id'].nunique()) if 'employee_id' in field_df.columns else len(field_df)
            mismatch_count = int(len(field_df))
            comparison_type = field_df['comparison_type'].iloc[0] if 'comparison_type' in field_df.columns else 'text'
            summary = {
                'field': field,
                'comparison_type': comparison_type,
                'mismatch_count': mismatch_count,
                'affected_employees': affected_employees,
                'employee_impact_rate': 0 if matched_count == 0 else affected_employees / matched_count,
            }
            if 'abs_difference' in field_df.columns:
                summary['total_abs_difference'] = ComparisonService._safe_float(field_df['abs_difference'].sum())
                summary['average_abs_difference'] = ComparisonService._safe_float(field_df['abs_difference'].mean())
                if 'difference' in field_df.columns:
                    summary['net_difference'] = ComparisonService._safe_float(field_df['difference'].sum())
            field_summary.append(summary)

        field_summary = sorted(
            field_summary,
            key=lambda item: (
                item.get('total_abs_difference', 0),
                item.get('mismatch_count', 0),
                item.get('affected_employees', 0),
            ),
            reverse=True,
        )

        largest_variance_field = next(
            (item for item in field_summary if item.get('total_abs_difference', 0) > 0),
            field_summary[0] if field_summary else None,
        )

        total_abs_difference = (
            ComparisonService._safe_float(mismatches_df['abs_difference'].sum())
            if 'abs_difference' in mismatches_df.columns else 0
        )

        return {
            'matched_rate': 0 if matched_count == 0 else int(mismatches_df['employee_id'].nunique()) / matched_count,
            'field_summary': field_summary,
            'largest_variance_field': largest_variance_field,
            'total_abs_difference': total_abs_difference,
            'numeric_fields_compared': len(numeric_fields),
            'text_fields_compared': len(text_fields),
            'total_fields_compared': total_fields_compared,
        }

    @staticmethod
    def _normalized_id_series(series: pd.Series, normalize_ids: bool, keep_digits: int) -> pd.Series:
        return series.apply(
            lambda x: ComparisonService._normalize_matching_id(x, normalize_ids, keep_digits)
        )

    @staticmethod
    def _normalize_comparison_value(value: Any, value_type: str) -> Any:
        if value_type in ('currency', 'number', 'numeric'):
            return DataCleaningService.clean_currency_value(value)

        if pd.isna(value):
            return ''

        if value_type == 'grade':
            return DataCleaningService.normalize_grade(value)

        if value_type == 'name':
            tokens = ComparisonService._name_tokens(value)
            return ' '.join(sorted(tokens))

        text = ComparisonService._plain_text(value)
        if value_type == 'case_sensitive':
            return text
        return ' '.join(text.upper().split())

    @staticmethod
    def _plain_text(value: Any) -> str:
        """A value as text, with whole numbers written without a decimal part.

        Excel stores account numbers and codes as numbers, and a column with any blank cell is
        read as floats, so 5511120000059541 arrives as 5511120000059541.0 while the other file
        has it as text. The float is turned into its integer and a written ".0" is dropped,
        as text: converting both sides to float would lose digits of long account numbers."""
        if isinstance(value, (float, np.floating)) and math.isfinite(value) and float(value).is_integer():
            return str(int(value))
        text = str(value).strip()
        whole = re.fullmatch(r'([-+]?\d+)\.0+', text)
        return whole.group(1) if whole else text

    @staticmethod
    def _formatted_numeric_value(value: Any) -> Tuple[Optional[float], bool]:
        if value is None or pd.isna(value):
            return 0.0, True
        if isinstance(value, (int, float, np.number)):
            return float(value), False

        text = str(value).strip()
        if text in ('', '-', '–', '—', '−'):
            return 0.0, True

        has_amount_format = any(marker in text for marker in (',', '.', 'GH₵', 'GHȼ', '₵'))
        cleaned = text.replace(',', '').replace('"', '').replace('GH₵', '').replace('GHȼ', '').replace('₵', '')
        try:
            number = float(cleaned)
        except ValueError:
            return None, False
        if not math.isfinite(number):
            return None, False
        return number, has_amount_format

    # Titles and suffixes that are not part of a person's name.
    _NAME_TITLES = {
        'MR', 'MRS', 'MS', 'MISS', 'DR', 'PROF', 'REV', 'HON', 'SIR', 'MADAM', 'ESQ',
        'JNR', 'JR', 'SNR', 'SR',
    }

    @staticmethod
    def _name_token_list(value: Any) -> List[str]:
        """Name words in written order: upper-cased, accents and titles removed.
        Apostrophes join ("O'Neil" -> ONEIL); other punctuation and hyphens split."""
        if value is None or (not isinstance(value, str) and pd.isna(value)):
            return []
        text = unicodedata.normalize('NFKD', str(value))
        text = ''.join(ch for ch in text if not unicodedata.combining(ch)).upper()
        text = text.replace("'", '').replace('’', '').replace('`', '')
        cleaned = ''.join(ch if ch.isalnum() else ' ' for ch in text)
        return [t for t in cleaned.split() if t and t not in ComparisonService._NAME_TITLES]

    @staticmethod
    def _name_tokens(value: Any) -> set:
        return set(ComparisonService._name_token_list(value))

    @staticmethod
    def _names_differ(value1: Any, value2: Any) -> bool:
        tokens1 = ComparisonService._name_tokens(value1)
        tokens2 = ComparisonService._name_tokens(value2)
        if not tokens1 and not tokens2:
            return False
        if not tokens1 or not tokens2:
            return True
        overlap = len(tokens1 & tokens2)
        similarity = overlap / max(len(tokens1), len(tokens2))
        return similarity < 0.65

    @staticmethod
    def _name_match_key(value: Any) -> str:
        """Build an order-independent key for a conservative name fallback match."""
        return ' '.join(sorted(ComparisonService._name_tokens(value)))

    # Fuzzy name linking thresholds (0-100).
    NAME_LINK_THRESHOLD = 88       # auto-link at or above this score
    NAME_SUGGEST_THRESHOLD = 70    # below the link threshold but worth a reviewer's look
    NAME_LINK_MARGIN = 5           # best candidate must beat the runner-up by this much
    NAME_ONE_WORD_CAP = 75.0       # ceiling for a one-word name against a longer one
    NAME_IDENTITY_AGREE_BONUS = 15     # same account / SSNIT / Ghana Card number
    NAME_IDENTITY_CONFLICT_PENALTY = 30  # those numbers present on both sides but different
    _TOKEN_MATCH = 0.8             # a name word counts as matched at this similarity

    # Columns that identify a person besides the staff ID, grouped by meaning.
    _IDENTITY_COLUMN_KEYWORDS = (
        ('Account number', ('account', 'acct', 'acc')),
        ('SSNIT number', ('ssnit', 'ssf', 'social')),
        ('Ghana Card number', ('ghana', 'nia', 'national', 'card')),
        ('TIN', ('tin',)),
    )

    @staticmethod
    def _identity_value(value: Any) -> str:
        """Normalize an account/SSNIT/card number: letters and digits only, leading zeros
        dropped (spreadsheets often lose them in one file but not the other)."""
        if value is None or (not isinstance(value, str) and pd.isna(value)):
            return ''
        text = DataCleaningService.normalize_staff_id(value)
        return ''.join(ch for ch in text.upper() if ch.isalnum()).lstrip('0')

    @classmethod
    def _looks_like_identifier(cls, series: pd.Series) -> bool:
        """Mostly unique, mostly-digit codes of 6+ characters (not amounts or bank names)."""
        values = [cls._identity_value(v) for v in series.tolist()]
        values = [v for v in values if v]
        if len(values) < 2:
            return False
        id_like = [v for v in values if len(v) >= 6 and sum(ch.isdigit() for ch in v) / len(v) >= 0.5]
        return len(id_like) / len(values) >= 0.8 and len(set(values)) / len(values) >= 0.9

    @classmethod
    def _identity_column_pairs(
        cls, df1: pd.DataFrame, df2: pd.DataFrame, exclude1: set, exclude2: set,
    ) -> List[Tuple[str, str, str]]:
        """Pairs (meaning, file1 column, file2 column) of identity columns present in both files."""
        def words(column: Any) -> set:
            return set(''.join(ch if ch.isalnum() else ' ' for ch in str(column).lower()).split())

        def find(df: pd.DataFrame, keywords: Tuple[str, ...], exclude: set) -> Optional[str]:
            for column in df.columns:
                if column in exclude or not (words(column) & set(keywords)):
                    continue
                if cls._looks_like_identifier(df[column]):
                    return column
            return None

        pairs = []
        for meaning, keywords in cls._IDENTITY_COLUMN_KEYWORDS:
            column1 = find(df1, keywords, exclude1)
            column2 = find(df2, keywords, exclude2)
            if column1 is not None and column2 is not None:
                pairs.append((meaning, column1, column2))
        return pairs

    @staticmethod
    def _name_word_similarity(a: str, b: str) -> float:
        """Similarity of two name words, 0-1. An initial matches the word it abbreviates."""
        if a == b:
            return 1.0
        if len(a) == 1 or len(b) == 1:
            return 0.9 if a[0] == b[0] else 0.0
        return rapidfuzz_fuzz.ratio(a, b) / 100.0

    @classmethod
    def _name_similarity(cls, name1: Any, name2: Any) -> Tuple[float, str]:
        """Score how likely two names belong to the same person (0-100), with a short reason.

        Tolerates word order, typos ("Rosemery"/"Rosemary"), initials ("K. Mensah"),
        an extra middle name, and split or joined words ("Abdul Rahman"/"Abdulrahman").
        Needs at least two matching words (or one, for single-word names), at least one of
        them a full word, so a shared surname alone ("Kofi Mensah"/"Ama Mensah") never links.
        """
        tokens1 = cls._name_token_list(name1)
        tokens2 = cls._name_token_list(name2)
        if not tokens1 or not tokens2:
            return 0.0, ''
        if sorted(set(tokens1)) == sorted(set(tokens2)):
            return 100.0, 'same name words'

        # Split or joined words: compare the names with spaces removed.
        joined = max(
            rapidfuzz_fuzz.ratio(''.join(tokens1), ''.join(tokens2)),
            rapidfuzz_fuzz.ratio(''.join(sorted(tokens1)), ''.join(sorted(tokens2))),
        )

        shorter, longer = (tokens1, tokens2) if len(tokens1) <= len(tokens2) else (tokens2, tokens1)
        pairs = sorted(
            (
                (cls._name_word_similarity(a, b), i, j)
                for i, a in enumerate(shorter)
                for j, b in enumerate(longer)
            ),
            reverse=True,
        )
        used_short, used_long, aligned = set(), set(), []
        for similarity, i, j in pairs:
            if i in used_short or j in used_long:
                continue
            used_short.add(i)
            used_long.add(j)
            aligned.append((similarity, shorter[i], longer[j]))

        strong = [(s, a, b) for s, a, b in aligned if s >= cls._TOKEN_MATCH]
        full_word_strong = [1 for s, a, b in strong if len(a) > 1 and len(b) > 1]
        enough_words = len(strong) >= min(2, len(shorter)) and bool(full_word_strong)

        aligned_score = 0.0
        if enough_words:
            # Squared, so a spelling difference costs more than it would linearly:
            # "Kojo Annan"/"Kojo Anane" lands below the link threshold unless corroborated.
            mean = sum(s * s for s, _, _ in aligned) / len(shorter)
            extra_words = len(longer) - len(shorter)
            aligned_score = max(0.0, mean * 100 - 3 * extra_words)

        # Only a different word count can mean words were split or joined.
        if len(tokens1) != len(tokens2) and joined >= 92 and joined > aligned_score:
            return round(float(joined), 1), 'same letters with words split or joined differently'
        if not enough_words:
            return 0.0, ''
        if len(shorter) == 1 and len(longer) > 1:
            # A one-word name ("Mensah") cannot tell people sharing it apart.
            return min(round(aligned_score, 1), cls.NAME_ONE_WORD_CAP), 'only one name word to compare'

        notes = []
        if any(len(a) == 1 or len(b) == 1 for s, a, b in strong):
            notes.append('initial')
        if any(s < 1.0 and len(a) > 1 and len(b) > 1 for s, a, b in strong):
            notes.append('spelling difference')
        if len(longer) > len(shorter):
            notes.append('extra name word')
        if tokens1 != tokens2 and sorted(tokens1) == sorted(tokens2):
            notes.append('different word order')
        return round(aligned_score, 1), ', '.join(notes) or 'similar name'

    @classmethod
    def _match_unmatched_ids_by_name(
        cls,
        df1: pd.DataFrame,
        df2: pd.DataFrame,
        merge_col: str,
        name_col1: Optional[str],
        name_col2: Optional[str],
        id_col1: str,
        id_col2: str,
    ) -> Tuple[Dict[str, Dict[str, Any]], List[Dict[str, Any]]]:
        """Link employees whose IDs differ between the files, using their names.

        1. Exact: the same set of name words, occurring once among the unmatched rows of each file.
        2. Fuzzy: a similar name (see ``_name_similarity``) scoring at least NAME_LINK_THRESHOLD,
           where each is the other's best candidate and beats the runner-up on both sides by
           NAME_LINK_MARGIN. Anything ambiguous is left unlinked: a false payroll match is
           riskier than a manual review.

        Linked rows get a shared synthetic ID in ``merge_col``. Returns
        ``(links, suggestions)``: links maps each synthetic ID to how it was matched;
        suggestions are close pairs that were not linked, for a reviewer to confirm.
        """
        links: Dict[str, Dict[str, Any]] = {}
        if not name_col1 or not name_col2 or name_col1 not in df1.columns or name_col2 not in df2.columns:
            return links, []

        # Rows whose ID has no counterpart, including rows with a blank ID.
        ids1 = set(df1[merge_col]) - {''}
        ids2 = set(df2[merge_col]) - {''}
        unmatched1 = df1.loc[~df1[merge_col].isin(ids2)].copy()
        unmatched2 = df2.loc[~df2[merge_col].isin(ids1)].copy()
        unmatched1['_name_match_key'] = unmatched1[name_col1].apply(cls._name_match_key)
        unmatched2['_name_match_key'] = unmatched2[name_col2].apply(cls._name_match_key)

        # ── 1. Exact name-word match ──────────────────────────────────────────────
        counts1 = unmatched1.loc[unmatched1['_name_match_key'] != '', '_name_match_key'].value_counts()
        counts2 = unmatched2.loc[unmatched2['_name_match_key'] != '', '_name_match_key'].value_counts()
        unique_keys = sorted(set(counts1[counts1 == 1].index) & set(counts2[counts2 == 1].index))

        for key in unique_keys:
            synthetic_id = f'_name_match:{key}'
            index1 = unmatched1.index[unmatched1['_name_match_key'] == key]
            index2 = unmatched2.index[unmatched2['_name_match_key'] == key]
            df1.loc[index1, merge_col] = synthetic_id
            df2.loc[index2, merge_col] = synthetic_id
            links[synthetic_id] = {
                'method': 'unique_name_match',
                'score': 100.0,
                'reason': 'same name words',
            }
        linked_keys = set(unique_keys)
        remaining1 = unmatched1[
            (unmatched1['_name_match_key'] != '') & ~unmatched1['_name_match_key'].isin(linked_keys)
        ]
        remaining2 = unmatched2[
            (unmatched2['_name_match_key'] != '') & ~unmatched2['_name_match_key'].isin(linked_keys)
        ]
        if remaining1.empty or remaining2.empty:
            return links, []

        # ── 2. Fuzzy name match ───────────────────────────────────────────────────
        names1 = remaining1[name_col1].tolist()
        names2 = remaining2[name_col2].tolist()
        # Cheap vectorised pre-filter; the careful score only runs on plausible pairs.
        prefilter = rapidfuzz_process.cdist(
            remaining1['_name_match_key'].tolist(),
            remaining2['_name_match_key'].tolist(),
            scorer=rapidfuzz_fuzz.token_set_ratio,
            score_cutoff=50,
        )
        identity_pairs = cls._identity_column_pairs(
            df1, df2,
            exclude1={id_col1, name_col1, merge_col},
            exclude2={id_col2, name_col2, merge_col},
        )

        def identity_evidence(i: int, j: int) -> Tuple[List[str], List[str]]:
            agree, conflict = [], []
            for meaning, column1, column2 in identity_pairs:
                value1 = cls._identity_value(remaining1.iloc[i][column1])
                value2 = cls._identity_value(remaining2.iloc[j][column2])
                if value1 and value2:
                    (agree if value1 == value2 else conflict).append(meaning)
            return agree, conflict

        # Name similarity, adjusted by any account / SSNIT / Ghana Card number both files hold.
        scores: Dict[Tuple[int, int], Tuple[float, str]] = {}
        for i, j in zip(*np.nonzero(prefilter)):
            i, j = int(i), int(j)
            score, reason = cls._name_similarity(names1[i], names2[j])
            if score < cls.NAME_SUGGEST_THRESHOLD:
                continue
            agree, conflict = identity_evidence(i, j)
            if agree and not conflict:
                score = min(100.0, score + cls.NAME_IDENTITY_AGREE_BONUS)
                reason += f"; same {', '.join(agree)}"
            elif conflict and not agree:
                score = max(0.0, score - cls.NAME_IDENTITY_CONFLICT_PENALTY)
                reason += f"; different {', '.join(conflict)}"
            elif agree and conflict:
                reason += f"; same {', '.join(agree)} but different {', '.join(conflict)}"
            scores[(i, j)] = (round(score, 1), reason)

        # Candidates for each employee on either side, best first.
        best_for_row1: Dict[int, List[Tuple[float, int]]] = {}
        best_for_row2: Dict[int, List[Tuple[float, int]]] = {}
        for (i, j), (score, _) in scores.items():
            best_for_row1.setdefault(i, []).append((score, j))
            best_for_row2.setdefault(j, []).append((score, i))
        for candidates in (*best_for_row1.values(), *best_for_row2.values()):
            candidates.sort(reverse=True)
        rows1 = set(best_for_row1)

        def runner_up(candidates: List[Tuple[float, int]]) -> float:
            return candidates[1][0] if len(candidates) > 1 else 0.0

        linked1, linked2 = set(), set()
        for i in sorted(rows1):
            best_score, j = best_for_row1[i][0]
            mutual = best_for_row2[j][0][1] == i
            clear = (
                best_score - runner_up(best_for_row1[i]) >= cls.NAME_LINK_MARGIN
                and best_score - runner_up(best_for_row2[j]) >= cls.NAME_LINK_MARGIN
            )
            if best_score >= cls.NAME_LINK_THRESHOLD and mutual and clear:
                synthetic_id = f'_name_match:fuzzy:{i}:{j}'
                df1.loc[remaining1.index[i], merge_col] = synthetic_id
                df2.loc[remaining2.index[j], merge_col] = synthetic_id
                links[synthetic_id] = {
                    'method': 'fuzzy_name_match',
                    'score': best_score,
                    'reason': scores[(i, j)][1],
                }
                linked1.add(i)
                linked2.add(j)

        # Close pairs that were not linked, for a reviewer to confirm (best two per employee).
        suggestions: List[Dict[str, Any]] = []
        for i in sorted(rows1 - linked1):
            candidates = [(s, j) for s, j in best_for_row1[i] if j not in linked2][:2]
            for score, j in candidates:
                suggestions.append({
                    'file1_id': cls._json_safe_scalar(remaining1.iloc[i][id_col1]),
                    'file2_id': cls._json_safe_scalar(remaining2.iloc[j][id_col2]),
                    'file1_name': cls._json_safe_scalar(names1[i]),
                    'file2_name': cls._json_safe_scalar(names2[j]),
                    'score': score,
                    'reason': scores[(i, j)][1],
                    'not_linked_because': (
                        'similarity is below the automatic-link threshold'
                        if score < cls.NAME_LINK_THRESHOLD
                        else 'more than one employee has a similar name'
                    ),
                })
        return links, suggestions

    @staticmethod
    def _find_context_column(columns: Any, terms: List[str]) -> Optional[str]:
        """Find a grade/notch context column without requiring it to be audited."""
        for column in columns:
            normalized = ''.join(ch for ch in str(column).lower() if ch.isalnum())
            if any(term in normalized for term in terms):
                return column
        return None

    @staticmethod
    def _basic_salary_aliases() -> set:
        """Normalized aliases for basic/monthly salary columns, sourced from column_definitions.json
        so shorthand headers (e.g. "MTHLY SALARY") are recognized without hardcoding every variant."""
        aliases = {'basicsalary', 'basicpay', 'monthlysalary', 'monthlybasic', 'basic'}
        for entry in get_catalog():
            if str(entry.get('label', '')).strip().lower() not in ('basic salary', 'mthly salary'):
                continue
            for alias in entry.get('aliases', []) or []:
                normalized = ''.join(ch for ch in str(alias).lower() if ch.isalnum())
                if normalized:
                    aliases.add(normalized)
        return aliases

    @classmethod
    def _find_basic_salary_column(cls, columns: Any) -> Optional[str]:
        aliases = cls._basic_salary_aliases()
        prefixes = tuple(a for a in aliases if a.startswith(('basic', 'monthly', 'mthly')))
        for column in columns:
            normalized = ''.join(ch for ch in str(column).lower() if ch.isalnum())
            if normalized in aliases or normalized.startswith(prefixes):
                return column
        return None

    @staticmethod
    def _is_blank_or_zero(value: Any) -> bool:
        if value is None:
            return True
        try:
            if bool(pd.isna(value)):
                return True
        except (TypeError, ValueError):
            pass
        text = str(value).strip().lower().replace(',', '')
        if text in {'', 'nan', 'none', 'null', '<na>', 'nat', '-', '–', '—', 'n/a', 'na'}:
            return True
        try:
            return float(text) == 0
        except (TypeError, ValueError):
            return False

    @classmethod
    def _missing_basic_salary_rows(
        cls, df: pd.DataFrame, id_column: str, name_column: Optional[str], basic_column: Optional[str]
    ) -> Tuple[int, List[Dict[str, Any]], pd.DataFrame]:
        if not basic_column or basic_column not in df.columns:
            return 0, [], df.iloc[0:0].copy()
        missing = df[df[basic_column].apply(cls._is_blank_or_zero)].copy()
        samples = []
        for index, row in missing.head(cls.PAGE_LIST_LIMIT).iterrows():
            samples.append({
                'row_number': int(index) + 2,
                'employee_id': cls._json_safe_scalar(row.get(id_column)),
                'employee_name': cls._json_safe_scalar(row.get(name_column)) if name_column else None,
                'basic_salary': cls._json_safe_scalar(row.get(basic_column)),
            })
        return len(missing), samples, missing

    @classmethod
    def drop_missing_basic_salary_rows(cls, file_id: str) -> int:
        """Remove rows with a blank or zero basic salary from an uploaded file."""
        from app.services.file_service import FileService

        df = FileService.get_dataframe(file_id)
        if df is None:
            raise ValueError("File not found")

        basic_column = cls._find_basic_salary_column(df.columns)
        if not basic_column:
            raise ValueError("No basic salary column found")

        missing_mask = df[basic_column].apply(cls._is_blank_or_zero)
        removed_count = int(missing_mask.sum())
        if removed_count:
            FileService.update_dataframe(file_id, df.loc[~missing_mask].reset_index(drop=True))
        return removed_count

    @staticmethod
    def _values_differ(value1: Any, value2: Any, value_type: str, tolerance: float) -> bool:
        if value_type == 'name':
            return ComparisonService._names_differ(value1, value2)

        normalized1 = ComparisonService._normalize_comparison_value(value1, value_type)
        normalized2 = ComparisonService._normalize_comparison_value(value2, value_type)

        if value_type in ('currency', 'number', 'numeric'):
            return exceeds_tolerance(float(normalized2) - float(normalized1), tolerance)

        numeric1, formatted1 = ComparisonService._formatted_numeric_value(value1)
        numeric2, formatted2 = ComparisonService._formatted_numeric_value(value2)
        if numeric1 is not None and numeric2 is not None and (formatted1 or formatted2):
            return numeric1 != numeric2

        return normalized1 != normalized2

    @staticmethod
    def compare_employee_data(df1: pd.DataFrame, df2: pd.DataFrame,
                              id_col1: str, id_col2: str,
                              column_mappings: List[Dict[str, str]],
                              name_col1: Optional[str] = None,
                              name_col2: Optional[str] = None,
                              normalize_ids: bool = True,
                              keep_digits: int = 5,
                              tolerance: float = 0.01,
                              match_unmatched_by_name: bool = False) -> Dict[str, Any]:
        """
        Compare employee records across files and return field-level issues.
        column_mappings: [{"file1": "Grade", "file2": "Rank", "label": "Grade", "type": "grade"}]
        """
        df1_work = df1.copy()
        df2_work = df2.copy()
        merge_col = '_comparison_id'
        df1_work[merge_col] = ComparisonService._normalized_id_series(
            df1_work[id_col1], normalize_ids, keep_digits
        )
        df2_work[merge_col] = ComparisonService._normalized_id_series(
            df2_work[id_col2], normalize_ids, keep_digits
        )

        name_links, name_match_suggestions = (
            ComparisonService._match_unmatched_ids_by_name(
                df1_work, df2_work, merge_col, name_col1, name_col2, id_col1, id_col2
            )
            if match_unmatched_by_name else ({}, [])
        )
        name_matched_ids = set(name_links)

        # Employees whose ID column could not be normalised (blank, None, non-numeric, etc.)
        # These are excluded from all matching — surface them so the caller can fix them.
        missing_id_mask1 = df1_work[merge_col] == ''
        missing_id_mask2 = df2_work[merge_col] == ''

        duplicate_ids_file1 = sorted(
            [x for x in df1_work[df1_work[merge_col].duplicated()][merge_col].unique().tolist() if x != '']
        )
        duplicate_ids_file2 = sorted(
            [x for x in df2_work[df2_work[merge_col].duplicated()][merge_col].unique().tolist() if x != '']
        )

        valid_ids1 = set(df1_work.loc[df1_work[merge_col] != '', merge_col])
        valid_ids2 = set(df2_work.loc[df2_work[merge_col] != '', merge_col])
        only_ids1 = valid_ids1 - valid_ids2
        only_ids2 = valid_ids2 - valid_ids1

        only_in_file1 = df1_work[df1_work[merge_col].isin(only_ids1)].copy()
        only_in_file2 = df2_work[df2_work[merge_col].isin(only_ids2)].copy()

        payload_cols1 = [merge_col, id_col1]
        payload_cols2 = [merge_col, id_col2]
        if name_col1 and name_col1 in df1_work.columns and name_col1 not in payload_cols1:
            payload_cols1.append(name_col1)
        if name_col2 and name_col2 in df2_work.columns and name_col2 not in payload_cols2:
            payload_cols2.append(name_col2)

        for mapping in column_mappings:
            col1 = mapping['file1']
            col2 = mapping['file2']
            if col1 not in payload_cols1:
                payload_cols1.append(col1)
            if col2 not in payload_cols2:
                payload_cols2.append(col2)

        grade_col1 = ComparisonService._find_context_column(df1_work.columns, ('grade', 'rank', 'level'))
        grade_col2 = ComparisonService._find_context_column(df2_work.columns, ('grade', 'rank', 'level'))
        notch_col1 = ComparisonService._find_context_column(df1_work.columns, ('notch', 'step'))
        notch_col2 = ComparisonService._find_context_column(df2_work.columns, ('notch', 'step'))
        for context_col, payload_cols in (
            (grade_col1, payload_cols1), (grade_col2, payload_cols2),
            (notch_col1, payload_cols1), (notch_col2, payload_cols2),
        ):
            if context_col and context_col not in payload_cols:
                payload_cols.append(context_col)

        # Grade/Notch drive an employee's basic salary — report them as their own flagged
        # difference instead of repeating them as a footnote under every other mismatch.
        mapped_pairs = {(m['file1'], m['file2']) for m in column_mappings}
        grade_covered = bool(grade_col1) and bool(grade_col2) and (grade_col1, grade_col2) in mapped_pairs
        notch_covered = bool(notch_col1) and bool(notch_col2) and (notch_col1, notch_col2) in mapped_pairs

        merged = pd.merge(
            df1_work[df1_work[merge_col] != ''][payload_cols1],
            df2_work[df2_work[merge_col] != ''][payload_cols2],
            on=merge_col,
            how='inner',
            suffixes=('_file1', '_file2')
        )
        if match_unmatched_by_name:
            # This is a separate, targeted audit. Never re-audit employees who already
            # matched by ID in the original payroll run.
            merged = merged[merged[merge_col].isin(name_matched_ids)].copy()

        def merged_col_name(column: str, side: str) -> str:
            suffix = f'_{side}'
            suffixed = f'{column}{suffix}'
            return suffixed if suffixed in merged.columns else column

        mismatch_rows = []
        matched_without_differences = 0

        def first_present(*values: Any) -> Any:
            for value in values:
                if value is not None and not (isinstance(value, float) and pd.isna(value)) and str(value).strip():
                    return value
            return None

        for _, row in merged.iterrows():
            employee_issue_count = 0
            first_issue_index = len(mismatch_rows)
            name_link = name_links.get(row[merge_col])
            employee_id = (
                first_present(
                    row[merged_col_name(id_col2, 'file2')],
                    row[merged_col_name(id_col1, 'file1')],
                    row[merged_col_name(name_col2, 'file2')] if name_col2 else None,
                )
                if name_link
                else row[merge_col]
            )

            if name_link:
                employee_issue_count += 1
                issue = {
                    'issue_type': 'field_mismatch',
                    'employee_id': employee_id,
                    'file1_id': row[merged_col_name(id_col1, 'file1')],
                    'file2_id': row[merged_col_name(id_col2, 'file2')],
                    'field': 'Employee ID',
                    'file1_column': id_col1,
                    'file2_column': id_col2,
                    'file1_value': row[merged_col_name(id_col1, 'file1')],
                    'file2_value': row[merged_col_name(id_col2, 'file2')],
                    'comparison_type': 'text',
                }
                if name_col1 and merged_col_name(name_col1, 'file1') in merged.columns:
                    issue['file1_name'] = row[merged_col_name(name_col1, 'file1')]
                if name_col2 and merged_col_name(name_col2, 'file2') in merged.columns:
                    issue['file2_name'] = row[merged_col_name(name_col2, 'file2')]
                mismatch_rows.append({
                    key: ComparisonService._json_safe_scalar(value)
                    for key, value in issue.items()
                })

            for mapping in column_mappings:
                col1 = mapping['file1']
                col2 = mapping['file2']
                value_type = mapping.get('type', 'text')
                label = mapping.get('label') or mapping.get('field') or col1
                field_tolerance = tolerance
                if value_type in ('currency', 'number', 'numeric') and mapping.get('threshold') not in (None, ''):
                    field_tolerance = max(0, float(mapping['threshold']))
                source_col = merged_col_name(col1, 'file1')
                target_col = merged_col_name(col2, 'file2')
                value1 = row[source_col]
                value2 = row[target_col]

                if ComparisonService._values_differ(value1, value2, value_type, field_tolerance):
                    employee_issue_count += 1
                    issue = {
                        'issue_type': 'field_mismatch',
                        'employee_id': employee_id,
                        'file1_id': row[merged_col_name(id_col1, 'file1')],
                        'file2_id': row[merged_col_name(id_col2, 'file2')],
                        'field': label,
                        'file1_column': col1,
                        'file2_column': col2,
                        'file1_value': value1 if value_type in ('currency', 'number', 'numeric') or pd.isna(value1) else ComparisonService._plain_text(value1),
                        'file2_value': value2 if value_type in ('currency', 'number', 'numeric') or pd.isna(value2) else ComparisonService._plain_text(value2),
                        'comparison_type': value_type,
                        'category': mapping.get('category'),
                    }
                    if value_type in ('currency', 'number', 'numeric'):
                        clean1 = DataCleaningService.clean_currency_value(value1)
                        clean2 = DataCleaningService.clean_currency_value(value2)
                        issue['difference'] = round(clean2 - clean1, 2)
                        issue['abs_difference'] = abs(issue['difference'])
                        issue['threshold'] = field_tolerance
                    if name_col1 and merged_col_name(name_col1, 'file1') in merged.columns:
                        issue['file1_name'] = row[merged_col_name(name_col1, 'file1')]
                    if name_col2 and merged_col_name(name_col2, 'file2') in merged.columns:
                        issue['file2_name'] = row[merged_col_name(name_col2, 'file2')]
                    mismatch_rows.append({
                        key: ComparisonService._json_safe_scalar(value)
                        for key, value in issue.items()
                    })

            for context_name, context_col1, context_col2, covered in (
                ('Grade', grade_col1, grade_col2, grade_covered),
                ('Notch', notch_col1, notch_col2, notch_covered),
            ):
                if covered or not context_col1 or not context_col2:
                    continue
                source_col = merged_col_name(context_col1, 'file1')
                target_col = merged_col_name(context_col2, 'file2')
                if source_col not in merged.columns or target_col not in merged.columns:
                    continue
                value1 = row[source_col]
                value2 = row[target_col]
                if not ComparisonService._values_differ(value1, value2, 'text', tolerance):
                    continue
                employee_issue_count += 1
                issue = {
                    'issue_type': 'field_mismatch',
                    'employee_id': employee_id,
                    'file1_id': row[merged_col_name(id_col1, 'file1')],
                    'file2_id': row[merged_col_name(id_col2, 'file2')],
                    'field': context_name,
                    'file1_column': context_col1,
                    'file2_column': context_col2,
                    'file1_value': value1,
                    'file2_value': value2,
                    'comparison_type': 'text',
                    'category': 'grade_notch',
                }
                if name_col1 and merged_col_name(name_col1, 'file1') in merged.columns:
                    issue['file1_name'] = row[merged_col_name(name_col1, 'file1')]
                if name_col2 and merged_col_name(name_col2, 'file2') in merged.columns:
                    issue['file2_name'] = row[merged_col_name(name_col2, 'file2')]
                mismatch_rows.append({
                    key: ComparisonService._json_safe_scalar(value)
                    for key, value in issue.items()
                })

            # Every difference of a name-linked employee records how the link was made,
            # so a reviewer can weigh a fuzzy link differently from an ID match.
            if name_link:
                for issue_row in mismatch_rows[first_issue_index:]:
                    issue_row['matching_method'] = name_link['method']
                    issue_row['name_match_score'] = name_link['score']
                    issue_row['name_match_reason'] = name_link['reason']

            if employee_issue_count == 0:
                matched_without_differences += 1

        mismatches_df = pd.DataFrame(mismatch_rows)
        if len(mismatches_df) > 0:
            sort_cols = ['employee_id', 'field']
            if 'abs_difference' in mismatches_df.columns:
                sort_cols = ['abs_difference', 'employee_id', 'field']
                mismatches_df = mismatches_df.sort_values(sort_cols, ascending=[False, True, True])
            else:
                mismatches_df = mismatches_df.sort_values(sort_cols)

        issue_employee_count = (
            int(mismatches_df['employee_id'].nunique()) if len(mismatches_df) > 0 else 0
        )

        analytics = ComparisonService._build_employee_data_analytics(
            mismatches_df,
            len(merged),
            column_mappings,
        )

        only_in_file1_clean = ComparisonService._json_safe_dataframe(
            only_in_file1.drop(columns=[merge_col], errors='ignore')
        )
        only_in_file2_clean = ComparisonService._json_safe_dataframe(
            only_in_file2.drop(columns=[merge_col], errors='ignore')
        )
        mismatches_clean = ComparisonService._json_safe_dataframe(mismatches_df)

        basic_col1 = ComparisonService._find_basic_salary_column(df1_work.columns)
        basic_col2 = ComparisonService._find_basic_salary_column(df2_work.columns)
        missing_basic_count1, missing_basic_sample1, missing_basic_df1 = ComparisonService._missing_basic_salary_rows(
            df1_work, id_col1, name_col1, basic_col1
        )
        missing_basic_count2, missing_basic_sample2, missing_basic_df2 = ComparisonService._missing_basic_salary_rows(
            df2_work, id_col2, name_col2, basic_col2
        )

        def missing_id_and_basic(df: pd.DataFrame, mask: pd.Series, basic_col: Optional[str]) -> int:
            if not basic_col or basic_col not in df.columns:
                return 0
            return int((mask & df[basic_col].apply(ComparisonService._is_blank_or_zero)).sum())

        id_mismatch_candidates = (
            [dict(suggestion, confident=False) for suggestion in name_match_suggestions]
            if match_unmatched_by_name
            else ComparisonService._id_mismatch_candidates(
                df1_work, df2_work, merge_col, name_col1, name_col2, id_col1, id_col2
            )
        )

        return {
            'total_file1': len(df1),
            'total_file2': len(df2),
            'matched': len(merged),
            'matched_by_name': len(name_matched_ids),
            'matched_by_similar_name': sum(
                1 for link in name_links.values() if link['method'] == 'fuzzy_name_match'
            ),
            'name_match_suggestions': name_match_suggestions,
            'only_in_file1': len(only_in_file1),
            'only_in_file2': len(only_in_file2),
            'employees_with_differences': issue_employee_count,
            'employees_without_differences': matched_without_differences,
            'field_differences': len(mismatches_df),
            'duplicate_ids_file1': len(duplicate_ids_file1),
            'duplicate_ids_file2': len(duplicate_ids_file2),
            'duplicate_id_samples_file1': duplicate_ids_file1[:20],
            'duplicate_id_samples_file2': duplicate_ids_file2[:20],
            'missing_id_count_file1': int(missing_id_mask1.sum()),
            'missing_id_count_file2': int(missing_id_mask2.sum()),
            'basic_salary_column_file1': basic_col1,
            'basic_salary_column_file2': basic_col2,
            'missing_basic_salary_count_file1': missing_basic_count1,
            'missing_basic_salary_count_file2': missing_basic_count2,
            'missing_basic_salary_sample_file1': missing_basic_sample1,
            'missing_basic_salary_sample_file2': missing_basic_sample2,
            'missing_id_sample_file1': ComparisonService._sample_missing_id_rows(
                df1_work[missing_id_mask1], id_col1, name_col1,
                limit=ComparisonService.PAGE_LIST_LIMIT, skip_columns={merge_col},
            ),
            'missing_id_sample_file2': ComparisonService._sample_missing_id_rows(
                df2_work[missing_id_mask2], id_col2, name_col2,
                limit=ComparisonService.PAGE_LIST_LIMIT, skip_columns={merge_col},
            ),
            'missing_id_and_basic_count_file1': missing_id_and_basic(df1_work, missing_id_mask1, basic_col1),
            'missing_id_and_basic_count_file2': missing_id_and_basic(df2_work, missing_id_mask2, basic_col2),
            'id_mismatch_candidates': id_mismatch_candidates,
            'missing_ids_df1': df1_work[missing_id_mask1].drop(columns=[merge_col], errors='ignore'),
            'missing_ids_df2': df2_work[missing_id_mask2].drop(columns=[merge_col], errors='ignore'),
            'missing_basic_salary_df1': missing_basic_df1.drop(columns=[merge_col], errors='ignore'),
            'missing_basic_salary_df2': missing_basic_df2.drop(columns=[merge_col], errors='ignore'),
            'analytics': analytics,
            'mismatches_df': mismatches_clean,
            'only_in_file1_df': only_in_file1_clean,
            'only_in_file2_df': only_in_file2_clean,
            'only_in_file1_preview': ComparisonService._sample_presence_rows(
                only_in_file1_clean,
                id_col1,
                name_col1,
                limit=ComparisonService.PAGE_LIST_LIMIT,
                basic_col=basic_col1,
            ),
            'only_in_file2_preview': ComparisonService._sample_presence_rows(
                only_in_file2_clean,
                id_col2,
                name_col2,
                limit=ComparisonService.PAGE_LIST_LIMIT,
                basic_col=basic_col2,
            ),
        }

    @staticmethod
    def find_common_employees(df1: pd.DataFrame, df2: pd.DataFrame,
                               id_col1: str, id_col2: str,
                               normalize_ids: bool = True,
                               keep_digits: int = 5) -> Tuple[set, set, set]:
        """
        Find employees in both files, only in file 1, and only in file 2.
        Invalid or non-matchable IDs are excluded from the comparison key space.
        """
        ids1 = set(
            ComparisonService._normalized_id_series(df1[id_col1], normalize_ids, keep_digits)
        )
        ids2 = set(
            ComparisonService._normalized_id_series(df2[id_col2], normalize_ids, keep_digits)
        )
        ids1.discard('')
        ids2.discard('')

        common = ids1 & ids2
        only_in_df1 = ids1 - ids2
        only_in_df2 = ids2 - ids1

        return common, only_in_df1, only_in_df2
    
    @staticmethod
    def compare_salaries(df1: pd.DataFrame, df2: pd.DataFrame,
                          id_col1: str, id_col2: str,
                          salary_col1: str, salary_col2: str,
                          name_col1: Optional[str] = None,
                          name_col2: Optional[str] = None,
                          normalize_ids: bool = True,
                          keep_digits: int = 5,
                          tolerance: float = 0.01) -> Dict[str, Any]:
        """
        Compare salaries between two files
        Returns comprehensive comparison results
        """
        # Prepare copies and rename salary/id columns to fixed names so that
        # identical column names across the two files don't clash after the merge.
        df1_clean = df1.copy()
        df2_clean = df2.copy()

        # Stable internal column names – immune to same-name collisions
        SAL1 = '_salary_file1'
        SAL2 = '_salary_file2'
        ID1  = '_orig_id_file1'
        ID2  = '_orig_id_file2'
        NAME1 = '_name_file1'
        NAME2 = '_name_file2'

        # Clean currency columns using the stable names
        df1_clean[SAL1] = df1_clean[salary_col1].apply(DataCleaningService.clean_currency_value)
        df2_clean[SAL2] = df2_clean[salary_col2].apply(DataCleaningService.clean_currency_value)

        # Preserve original ID values under stable names
        df1_clean[ID1] = df1_clean[id_col1]
        df2_clean[ID2] = df2_clean[id_col2]

        # Add normalized ID columns for merging
        if normalize_ids:
            df1_clean['_id_normalized'] = ComparisonService._normalized_id_series(
                df1_clean[id_col1], normalize_ids, keep_digits
            )
            df2_clean['_id_normalized'] = ComparisonService._normalized_id_series(
                df2_clean[id_col2], normalize_ids, keep_digits
            )
            merge_col = '_id_normalized'
        else:
            df1_clean['_id_str'] = ComparisonService._normalized_id_series(
                df1_clean[id_col1], normalize_ids, keep_digits
            )
            df2_clean['_id_str'] = ComparisonService._normalized_id_series(
                df2_clean[id_col2], normalize_ids, keep_digits
            )
            merge_col = '_id_str'

        df1_clean = df1_clean[df1_clean[merge_col] != ''].copy()
        df2_clean = df2_clean[df2_clean[merge_col] != ''].copy()

        # Build column lists using the stable names only
        cols1 = [merge_col, ID1, SAL1]
        cols2 = [merge_col, ID2, SAL2]

        if name_col1 and name_col1 in df1_clean.columns:
            df1_clean[NAME1] = df1_clean[name_col1]
            cols1.append(NAME1)
        if name_col2 and name_col2 in df2_clean.columns:
            df2_clean[NAME2] = df2_clean[name_col2]
            cols2.append(NAME2)

        # Merge – no suffix collisions because all payload columns are uniquely named
        merged = pd.merge(
            df1_clean[cols1],
            df2_clean[cols2],
            on=merge_col,
            how='inner'
        )

        # Rename stable internal names to friendly display names
        rename_map = {
            ID1: f'{id_col1}_file1',
            ID2: f'{id_col2}_file2',
            SAL1: f'{salary_col1}_file1',
            SAL2: f'{salary_col2}_file2',
        }
        if name_col1:
            rename_map[NAME1] = f'{name_col1}_file1'
        if name_col2:
            rename_map[NAME2] = f'{name_col2}_file2'
        merged = merged.rename(columns=rename_map)

        sal1_col = f'{salary_col1}_file1'
        sal2_col = f'{salary_col2}_file2'

        # Calculate difference
        # Rounded to cents so float error (0.0100000000002) doesn't push a difference over the
        # tolerance; a difference equal to the tolerance counts as no difference.
        merged['Difference'] = (merged[sal2_col] - merged[sal1_col]).round(2)
        merged['Abs_Difference'] = merged['Difference'].abs()

        # Separate by difference
        known = merged['Abs_Difference'].notna()
        differs = merged['Abs_Difference'].apply(lambda value: exceeds_tolerance(value, tolerance))
        no_diff = merged[known & ~differs].copy()
        with_diff = merged[known & differs].copy()
        
        # Sort by absolute difference
        with_diff = with_diff.sort_values('Abs_Difference', ascending=False)
        
        # Find employees only in each file
        common, only1, only2 = ComparisonService.find_common_employees(
            df1, df2, id_col1, id_col2, normalize_ids, keep_digits
        )
        
        # Get dataframes for employees only in each file
        if normalize_ids:
            only_in_file1 = df1[df1[id_col1].apply(
                lambda x: DataCleaningService.normalize_id_for_matching(x, keep_digits)
            ).isin(only1)].copy()
            only_in_file2 = df2[df2[id_col2].apply(
                lambda x: DataCleaningService.normalize_id_for_matching(x, keep_digits)
            ).isin(only2)].copy()
        else:
            only_in_file1 = df1[df1[id_col1].apply(
                DataCleaningService.normalize_staff_id
            ).isin(only1)].copy()
            only_in_file2 = df2[df2[id_col2].apply(
                DataCleaningService.normalize_staff_id
            ).isin(only2)].copy()
        
        # Calculate statistics
        stats = {}
        if len(with_diff) > 0:
            stats = {
                'max_difference': float(with_diff['Difference'].max()),
                'min_difference': float(with_diff['Difference'].min()),
                'avg_difference': float(with_diff['Difference'].mean()),
                'total_difference': float(with_diff['Difference'].sum()),
                'positive_differences': int((with_diff['Difference'] > 0).sum()),
                'negative_differences': int((with_diff['Difference'] < 0).sum())
            }
        
        return {
            'total_file1': len(df1),
            'total_file2': len(df2),
            'matched': len(merged),
            'only_in_file1': len(only_in_file1),
            'only_in_file2': len(only_in_file2),
            'with_differences': len(with_diff),
            'without_differences': len(no_diff),
            'statistics': stats,
            'comparison_df': merged,
            'no_difference_df': no_diff,
            'with_difference_df': with_diff,
            'only_in_file1_df': only_in_file1,
            'only_in_file2_df': only_in_file2
        }
    
    @staticmethod
    def compare_multiple_columns(df1: pd.DataFrame, df2: pd.DataFrame,
                                  id_col1: str, id_col2: str,
                                  column_mappings: List[Dict[str, str]],
                                  normalize_ids: bool = True,
                                  keep_digits: int = 5) -> Dict[str, Any]:
        """
        Compare multiple columns between two files
        column_mappings: [{"file1": "Basic", "file2": "Basic Salary", "type": "currency"}, ...]
        """
        results = {}
        
        for mapping in column_mappings:
            col1 = mapping['file1']
            col2 = mapping['file2']
            col_type = mapping.get('type', 'currency')
            
            if col1 not in df1.columns or col2 not in df2.columns:
                results[col1] = {'error': f'Column not found in one of the files'}
                continue
            
            comparison = ComparisonService.compare_salaries(
                df1, df2, id_col1, id_col2, col1, col2,
                normalize_ids=normalize_ids, keep_digits=keep_digits
            )
            
            results[col1] = {
                'with_differences': comparison['with_differences'],
                'without_differences': comparison['without_differences'],
                'statistics': comparison['statistics']
            }
        
        return results
    
    @staticmethod
    def generate_comparison_report(comparison_result: Dict[str, Any]) -> str:
        """
        Generate a text report from comparison results
        """
        lines = []
        lines.append("=" * 70)
        lines.append("PAYROLL COMPARISON REPORT")
        lines.append("=" * 70)
        lines.append("")
        lines.append(f"Total employees in File 1: {comparison_result['total_file1']}")
        lines.append(f"Total employees in File 2: {comparison_result['total_file2']}")
        lines.append(f"Employees in both files: {comparison_result['matched']}")
        lines.append(f"Only in File 1: {comparison_result['only_in_file1']}")
        lines.append(f"Only in File 2: {comparison_result['only_in_file2']}")
        lines.append("")
        lines.append(f"Employees with differences: {comparison_result['with_differences']}")
        lines.append(f"Employees without differences: {comparison_result['without_differences']}")
        
        if comparison_result['statistics']:
            lines.append("")
            lines.append("Statistics:")
            stats = comparison_result['statistics']
            lines.append(f"  Maximum difference: {stats['max_difference']:,.2f}")
            lines.append(f"  Minimum difference: {stats['min_difference']:,.2f}")
            lines.append(f"  Average difference: {stats['avg_difference']:,.2f}")
            lines.append(f"  Total difference: {stats['total_difference']:,.2f}")
        
        lines.append("=" * 70)
        
        return "\n".join(lines)
