export const MIN_MATCH_SCORE = 40;

// Tokens that mark a column as an identifier, never an amount.
const IDENTIFIER_TOKENS = new Set(['id', 'identifier', 'number', 'no', 'account', 'name', 'card']);

// Words too common in payroll headers to justify a match on their own
// ("Total Deductions" must not match "Total Allowable" just through "total").
const GENERIC_TOKENS = new Set([
  'total', 'other', 'sub', 'employee', 'employer', 'staff', 'tier', 'allowance',
  'deduction', 'salary', 'pay', 'amount', 'monthly', 'fund', 'contribution',
  'name', 'no', 'number', 'of', 'the', 'and', 'for', 'new', 'old',
]);

// Common payroll abbreviations and plurals, normalized before comparing.
const TOKEN_ALIASES = {
  ded: 'deduction', deds: 'deduction', deduct: 'deduction', deductions: 'deduction',
  allow: 'allowance', allowances: 'allowance', allce: 'allowance', alloc: 'allowance', allw: 'allowance',
  mthly: 'monthly', names: 'name', emp: 'employee', employees: 'employee',
  first: '1', second: '2', third: '3',
};

const EMPLOYEE_SIDE = new Set(['employee', 'staff']);
const EMPLOYER_SIDE = new Set(['employer']);

function normalizeNumber(text) {
  let number = Number(text);
  if (!Number.isFinite(number)) return text;
  // A bare fraction header such as "0.135" is a rate: treat it as 13.5%.
  if (text.includes('.') && number > 0 && number < 1) number *= 100;
  return String(Number(number.toFixed(4)));
}

// Returns the normalized tokens plus the ones written as abbreviations ("Resp.", "Entert.").
function tokenizeDetailed(value) {
  const text = String(value ?? '')
    .toLowerCase()
    // Collapse dotted abbreviations: "P.F" -> "pf", "P.A.Y.E" -> "paye".
    .replace(/\b([a-z])\.(?=[a-z]\b)/g, '$1');

  const tokens = [];
  const abbreviations = new Set();
  for (const match of text.matchAll(/\d+(?:\.\d+)?(?:st|nd|rd|th)?|[a-z]+/g)) {
    const raw = match[0];
    if (/^\d/.test(raw)) {
      tokens.push(normalizeNumber(raw.replace(/(st|nd|rd|th)$/, '')));
      continue;
    }
    const token = TOKEN_ALIASES[raw] || raw;
    tokens.push(token);
    if (text[match.index + raw.length] === '.') abbreviations.add(token);
  }
  return { tokens, abbreviations };
}

function tokenize(value) {
  return tokenizeDetailed(value).tokens;
}

const isNumberToken = token => /^\d/.test(token);

export function normalizeHeader(value) {
  return tokenize(value).join(' ');
}

const WORD_ENDINGS = ['s', 'es', 'ation', 'ations', 'ion', 'ions'];

// Exact, a written abbreviation ("Resp." -> responsibility), or the same word with a plain
// ending ("Meals" -> meal, "Transportation" -> transport). A whole word that merely starts
// another ("monthly" in "monthlysalary") is not a match.
function tokensMatch(a, b, abbreviations) {
  if (a === b) return true;
  if (isNumberToken(a) || isNumberToken(b)) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length < 4 || !longer.startsWith(shorter)) return false;
  return abbreviations.has(shorter) || WORD_ENDINGS.includes(longer.slice(shorter.length));
}

function hasPayPeriodConflict(columnTokens, aliasTokens) {
  const salaryTokens = new Set(['basic', 'salary', 'pay']);
  const isSalaryField = [...columnTokens, ...aliasTokens].some(token => salaryTokens.has(token));
  if (!isSalaryField) return false;

  // Payroll amounts are monthly unless stated, so only an annual/non-annual difference conflicts.
  return columnTokens.includes('annual') !== aliasTokens.includes('annual');
}

// Both carry rates/tier numbers and none agree: "Tier 3" is not "Tier 2", "13.5%" is not "5%".
function hasNumberConflict(columnTokens, aliasTokens) {
  const columnNumbers = columnTokens.filter(isNumberToken);
  const aliasNumbers = aliasTokens.filter(isNumberToken);
  if (!columnNumbers.length || !aliasNumbers.length) return false;
  return !columnNumbers.some(number => aliasNumbers.includes(number));
}

// When an alias names a side ("staff pf", "employer ssnit") the column must name the same
// side, so employee and employer contributions are never swapped. "Staff" counts as employee.
function hasSideConflict(columnTokens, aliasTokens) {
  const side = tokens => ({
    employee: tokens.some(token => EMPLOYEE_SIDE.has(token)),
    employer: tokens.some(token => EMPLOYER_SIDE.has(token)),
  });
  const column = side(columnTokens);
  const alias = side(aliasTokens);
  return (alias.employee && !column.employee) || (alias.employer && !column.employer) ||
    (column.employee && alias.employer) || (column.employer && alias.employee);
}

export function scoreColumnMatch(column, aliases, expectedType = '') {
  const { tokens: columnTokens, abbreviations } = tokenizeDetailed(column);
  const canonicalColumn = columnTokens.join('');

  if (expectedType === 'currency' && columnTokens.some(token => IDENTIFIER_TOKENS.has(token))) {
    return 0;
  }

  let score = 0;
  for (const alias of aliases) {
    const aliasTokens = tokenize(alias);
    const canonicalAlias = aliasTokens.join('');
    if (!canonicalAlias) continue;

    if (canonicalColumn === canonicalAlias) {
      score = Math.max(score, 100);
      continue;
    }

    if (
      hasPayPeriodConflict(columnTokens, aliasTokens) ||
      hasNumberConflict(columnTokens, aliasTokens) ||
      hasSideConflict(columnTokens, aliasTokens)
    ) continue;

    const matches = (ct, at) => tokensMatch(ct, at, abbreviations);
    const matchedAlias = aliasTokens.filter(at => columnTokens.some(ct => matches(ct, at)));

    if (matchedAlias.length === 0) {
      // Glued headers such as "BASICSALARY2026".
      if (
        canonicalColumn.length >= 5 && canonicalAlias.length >= 5 &&
        (canonicalColumn.includes(canonicalAlias) || canonicalAlias.includes(canonicalColumn))
      ) {
        score = Math.max(score, 60);
      }
      continue;
    }

    const matchedColumn = columnTokens.filter(ct => aliasTokens.some(at => matches(ct, at)));
    const distinctiveAlias = aliasTokens.filter(token => !GENERIC_TOKENS.has(token));
    const allDistinctiveMatched = distinctiveAlias.every(token => matchedAlias.includes(token));
    const anyDistinctiveMatched = matchedAlias.some(token => !GENERIC_TOKENS.has(token));
    const fullCoverage =
      matchedAlias.length === aliasTokens.length && matchedColumn.length === columnTokens.length;

    // Every meaningful word of the alias must appear in the column, and the match must
    // rest on at least one meaningful word unless the headers are the same words.
    if (!allDistinctiveMatched || !(anyDistinctiveMatched || fullCoverage)) continue;

    const aliasCoverage = matchedAlias.length / aliasTokens.length;
    const columnCoverage = matchedColumn.length / columnTokens.length;
    score = Math.max(score, Math.round(60 + 25 * aliasCoverage + 10 * columnCoverage));
  }

  return score;
}

export function findBestColumn(columns, aliases, usedColumns = new Set(), expectedType = '') {
  let bestColumn = '';
  let bestScore = 0;

  for (const column of columns) {
    if (usedColumns.has(column)) continue;
    const score = scoreColumnMatch(column, aliases, expectedType);
    if (score > bestScore) {
      bestScore = score;
      bestColumn = column;
    }
  }

  return bestScore >= MIN_MATCH_SCORE ? bestColumn : '';
}
