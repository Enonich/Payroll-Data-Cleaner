import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import Papa from 'papaparse';
import { ArrowLeftRight, Check, ChevronDown, Download, EyeOff, Key, RotateCcw, Search, Settings, SlidersHorizontal, Trash2, User, X } from 'lucide-react';
import DataTable from '../components/DataTable';
import FormField, { FieldTooltip } from '../components/FormField';
import { findBestColumn } from '../utils/columnMatching';
import {
  PAYROLL_FIELD_CATALOG,
  buildMergedCatalog,
  computeUndetectedColumns,
  inferPayrollMappingsForType,
} from '../utils/payrollAuditMappings';
import {
  listFiles,
  getFileColumns,
  selectFileSheet,
  compareEmployeeData,
  dropBlankBasicSalaryRows,
  getReconciliationRun,
  listReconciliationRuns,
  applyReconciliationAction,
  applyBulkReconciliationAction,
  exportApprovedReconciliationUpdates,
  exportRoleDifferences,
  exportInvestigatedDifferences,
  downloadCsv,
  getColumnDefinitions,
  addColumnDefinitionEntry,
  replaceColumnDefinitions,
  investigateEmployee,
  getEmployeeBundle,
} from '../services/api';

const AUDIT_RESULT_STORAGE_KEY = 'payroll-audit-result';

const toneClasses = {
  blue: 'bg-blue-50 text-blue-900 border-blue-100',
  green: 'bg-emerald-50 text-emerald-900 border-emerald-100',
  amber: 'bg-amber-50 text-amber-900 border-amber-100',
  rose: 'bg-rose-50 text-rose-900 border-rose-100',
  slate: 'bg-slate-50 text-slate-900 border-slate-100',
};

function inferIdColumn(columns) {
  const preferred = [
    ['employee id', 'employeeid', 'emp id', 'empid', 'staff id', 'staffid'],
    ['staff no', 'staff number', 'employee no', 'employee number', 'emp no'],
    ['id'],
  ];

  for (const aliases of preferred) {
    const found = findBestColumn(columns, aliases);
    if (found) return found;
  }
  return '';
}

function nameAuditSummary(summary = {}) {
  const paired = summary.matched_by_name || 0;
  const similar = summary.matched_by_similar_name || 0;
  const possible = summary.possible_name_matches || 0;
  let message = `Name-based audit completed: ${paired} unmatched employee(s) paired by name`;
  if (similar) message += ` (${similar} by a similar spelling)`;
  if (possible) message += `; ${possible} possible match(es) need your confirmation`;
  return message;
}

function inferNameColumn(columns) {
  return findBestColumn(columns, ['name', 'employee name', 'fullname', 'full name', 'staff name', 'name of employee']);
}

function inferFieldType(col1, col2, label) {
  const text = `${col1 || ''} ${col2 || ''} ${label || ''}`.toLowerCase();
  if (/salary|allowance|deduction|tax|pay|pf|ssf|tier|amount|total|home|relief|currency|bonus/.test(text)) {
    return 'currency';
  }
  return 'text';
}

function createEmptyMapping() {
  return { file1: '', file2: '', label: '', type: 'currency', category: 'auto', threshold: '' };
}

function formatNumber(value, digits = 0) {
  const num = Number(value || 0);
  return num.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatCurrency(value) {
  return formatNumber(value, 2);
}

function parseNumericValue(val) {
  if (val === null || val === undefined || val === '') return NaN;
  if (typeof val === 'number') return val;
  const str = String(val).replace(/[^0-9.-]/g, '');
  if (!str || str === '-' || str === '.') return NaN;
  const num = parseFloat(str);
  return isNaN(num) ? NaN : num;
}

function getIssueDifferenceVal(issue) {
  if (!issue) return null;
  if (issue.difference !== null && issue.difference !== undefined && issue.difference !== '') {
    const d = parseNumericValue(issue.difference);
    if (!isNaN(d)) return d;
  }
  const oldVal = parseNumericValue(issue.old_value);
  const newVal = parseNumericValue(issue.new_value);
  if (!isNaN(oldVal) && !isNaN(newVal)) {
    return newVal - oldVal;
  }
  return null;
}

function getComparableIssueNumber(value, allowPlainNumber = false) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  const text = String(value).trim();
  if (!text || /^[-–—−]$/.test(text) || /^[+]?(?:0+)(?:\.0+)?$/.test(text)) return 0;
  const hasAmountFormatting = /[,.]|GH₵|GHȼ|[$£€₵]/.test(text);
  if (!hasAmountFormatting && (!allowPlainNumber || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text))) return null;

  const number = parseNumericValue(text);
  return Number.isFinite(number) ? number : null;
}

// Default numeric tolerance: differences up to 5 pesewas are usually rounding, where each file
// rounds its items separately before adding them up.
const DEFAULT_TOLERANCE = 0.05;

// Matches the backend: the difference is counted in whole cents (so 1034.64 - 1034.63 is 0.01,
// not 0.0100000000002), and a difference equal to the tolerance is not flagged.
function exceedsTolerance(difference, tolerance) {
  const cents = Math.round(Math.abs(difference) * 100) / 100;
  return cents > Math.max(0, tolerance) + 1e-9;
}

function hasMeaningfulIssueDifference(issue, fallbackTolerance) {
  const thresholdValue = issue?.threshold ?? issue?.source?.threshold ?? fallbackTolerance;
  const threshold = Number.isFinite(Number(thresholdValue)) ? Math.max(0, Number(thresholdValue)) : 0.0001;
  const effectiveThreshold = Math.max(threshold, 0.0001);

  const oldValue = issue?.old_value ?? issue?.source?.file1_value;
  const newValue = issue?.new_value ?? issue?.source?.file2_value;
  const comparisonType = String(issue?.comparison_type ?? issue?.source?.comparison_type ?? '').toLowerCase();
  const hasAmountFormatting = [oldValue, newValue].some(value =>
    typeof value === 'number' || /[,.]|GH₵|GHȼ|[$£€₵]/.test(String(value ?? ''))
  );
  const compareAsNumber = ['currency', 'number', 'numeric'].includes(comparisonType) || hasAmountFormatting;
  const oldNumber = getComparableIssueNumber(oldValue, compareAsNumber);
  const newNumber = getComparableIssueNumber(newValue, compareAsNumber);
  if (oldNumber !== null && newNumber !== null) {
    return exceedsTolerance(newNumber - oldNumber, threshold);
  }

  const recordedDifference = issue?.difference !== null && issue?.difference !== undefined && issue?.difference !== ''
    ? parseNumericValue(issue.difference)
    : NaN;
  if (Number.isFinite(recordedDifference)) return exceedsTolerance(recordedDifference, effectiveThreshold);

  const oldText = String(oldValue ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  const newText = String(newValue ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  return oldText !== newText;
}

function MetricCard({ title, value, subtitle, tone = 'slate' }) {
  return (
    <div className={`rounded-xl border p-4 ${toneClasses[tone] || toneClasses.slate}`}>
      <p className="text-xs uppercase tracking-[0.08em] opacity-70">{title}</p>
      <p className="text-2xl font-semibold mt-1">{value}</p>
      {subtitle && <p className="text-xs mt-1 opacity-75">{subtitle}</p>}
    </div>
  );
}

function StackedPresenceBar({ summary, file1Name = 'File 1', file2Name = 'File 2' }) {
  const total = Math.max(1, (summary?.matched || 0) + (summary?.only_in_file1 || 0) + (summary?.only_in_file2 || 0));
  const segments = [
    { label: 'Matched', value: summary?.matched || 0, className: 'bg-blue-500' },
    { label: `Only in ${file1Name}`, value: summary?.only_in_file1 || 0, className: 'bg-amber-500' },
    { label: `Only in ${file2Name}`, value: summary?.only_in_file2 || 0, className: 'bg-rose-500' },
  ];

  return (
    <div className="space-y-2">
      <div className="h-4 w-full overflow-hidden rounded-full bg-slate-100">
        <div className="flex h-full w-full">
          {segments.map((segment) => (
            <div
              key={segment.label}
              className={segment.className}
              style={{ width: `${(segment.value / total) * 100}%` }}
              title={`${segment.label}: ${segment.value}`}
            />
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs text-slate-600">
        {segments.map((segment) => (
          <div key={segment.label} className="flex items-center gap-2">
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${segment.className}`} />
            <span>{segment.label}: {formatNumber(segment.value)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function FieldImpactChart({ fieldSummary }) {
  const items = (fieldSummary || []).slice(0, 8);
  const maxValue = Math.max(1, ...items.map((item) => item.total_abs_difference || item.mismatch_count || 0));

  if (items.length === 0) {
    return <p className="text-sm text-slate-500">No field differences found.</p>;
  }

  return (
    <div className="space-y-3">
      {items.map((item) => {
        const value = item.total_abs_difference || item.mismatch_count || 0;
        const valueLabel = item.total_abs_difference !== undefined ? formatCurrency(item.total_abs_difference) : formatNumber(item.mismatch_count);
        return (
          <div key={item.field} className="grid grid-cols-[minmax(0,1fr)_minmax(0,110px)] gap-3 items-center">
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-3 mb-1">
                <span className="text-sm font-medium text-slate-800 truncate">{item.field}</span>
                <span className="text-xs text-slate-500">{formatNumber(item.affected_employees)} emp.</span>
              </div>
              <div className="h-3 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-500 to-emerald-500"
                  style={{ width: `${(value / maxValue) * 100}%` }}
                />
              </div>
            </div>
            <div className="text-right min-w-0">
              <div className="text-sm font-semibold text-slate-800 truncate" title={valueLabel}>
                {valueLabel}
              </div>
              <div className="text-[11px] text-slate-500">
                {formatNumber(item.mismatch_count)} mismatches
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// A sheet's totals line ("TOTAL", "644 Employees") read as if it were an employee.
const TOTALS_ROW = /^(grand\s+)?totals?\b|^\d[\d,]*\s+(employees|staff|persons)$/i;
function isTotalsRow(row) {
  return TOTALS_ROW.test(String(row?.employee_id ?? '').trim()) || TOTALS_ROW.test(String(row?.employee_name ?? '').trim());
}

// A compact table inside a scroll box, with a sticky header.
function RowsTable({ columns, rows, rowKey, maxHeight = 'max-h-80' }) {
  return (
    <div className={`${maxHeight} overflow-y-auto rounded-lg border border-slate-200`}>
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
          <tr>
            {columns.map(col => (
              <th key={col.key} className={`px-3 py-2 font-medium ${col.align === 'right' ? 'text-right' : 'text-left'} ${col.className || ''}`}>{col.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((row, index) => (
            <tr key={rowKey ? rowKey(row, index) : index} className="hover:bg-slate-50/60">
              {columns.map(col => (
                <td key={col.key} className={`px-3 py-1.5 ${col.align === 'right' ? 'text-right' : ''} ${col.cellClassName || ''}`}>{col.render(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Every employee found in only one file, searchable, with the ones that may be the same
// person under another ID marked.
function EmployeeListCard({ title, rows, dotClass, downloadId, onDownload, pairedIds }) {
  const [query, setQuery] = useState('');
  const list = rows || [];
  const q = query.trim().toLowerCase();
  const shown = q
    ? list.filter(r => String(r.employee_id ?? '').toLowerCase().includes(q) || String(r.employee_name ?? '').toLowerCase().includes(q))
    : list;
  const hasBasic = list.some(r => r.basic_salary !== undefined);
  const columns = [
    { key: 'id', label: 'ID', className: 'w-28', render: r => <span className="font-mono text-slate-600">{r.employee_id ?? '—'}</span> },
    {
      key: 'name', label: 'Name', render: r => (
        <span className="text-slate-800">
          {r.employee_name || '—'}
          {isTotalsRow(r) && (
            <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500" title="The sheet's totals line, not a person">totals row</span>
          )}
          {pairedIds?.has(String(r.employee_id)) && (
            <span className="ml-2 rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700">different ID?</span>
          )}
        </span>
      ),
    },
    ...(hasBasic ? [{
      key: 'basic', label: 'Basic salary', align: 'right', className: 'w-32',
      render: r => <span className="font-mono tabular-nums text-slate-600">{r.basic_salary == null || r.basic_salary === '' ? '—' : formatCurrency(r.basic_salary)}</span>,
    }] : []),
  ];
  return (
    <div className="card p-4 space-y-3 min-w-0">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${dotClass}`} />
        <h3 className="text-sm font-semibold text-slate-800 truncate">{title}</h3>
        <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] tabular-nums text-slate-600">{formatNumber(list.length)}</span>
        {downloadId && (
          <button type="button" onClick={() => onDownload(downloadId)} className="ml-auto text-xs font-medium text-blue-600 hover:text-blue-800 inline-flex items-center gap-1">
            <Download className="h-3 w-3" /> Download
          </button>
        )}
      </div>
      {list.length === 0 ? (
        <p className="text-xs text-slate-400 py-6 text-center">Nobody — every employee here is also in the other file.</p>
      ) : (
        <>
          {list.length > 8 && (
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search ID or name…" className="input text-xs py-1.5 pl-8 w-full" />
            </div>
          )}
          <RowsTable columns={columns} rows={shown} rowKey={(r, i) => `${r.employee_id}-${i}`} />
          {q && shown.length === 0 && <p className="text-xs text-slate-400">No match for “{query}”.</p>}
        </>
      )}
    </div>
  );
}

// Employees in only one file whose names suggest they are one person with two IDs.
function IdMismatchCard({ pairs, file1Name, file2Name, nameMatched, onMatchByName, busy }) {
  if (!pairs?.length) return null;
  const likely = pairs.filter(p => p.confident).length;
  return (
    <div className="card p-5 space-y-3 border-violet-200">
      <div className="flex flex-wrap items-start gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Same person, different ID?</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            {formatNumber(pairs.length)} name{pairs.length === 1 ? '' : 's'} in one list closely match a name in the other
            {likely > 0 && !nameMatched ? `; ${formatNumber(likely)} would be linked automatically by name matching` : ''}.
            {!nameMatched && ' Comparing them by name runs a separate audit of just these employees; this audit stays as it is.'}
          </p>
        </div>
        {!nameMatched && onMatchByName && (
          <button type="button" onClick={onMatchByName} disabled={busy} className="btn btn-secondary text-xs ml-auto disabled:opacity-40">
            {busy ? 'Matching by name…' : 'Compare these by name'}
          </button>
        )}
      </div>
      <RowsTable
        maxHeight="max-h-72"
        rows={pairs}
        columns={[
          { key: 'a', label: file1Name, render: p => <><span className="text-slate-800">{p.file1_name || '—'}</span> <span className="font-mono text-slate-400 ml-1">{p.file1_id ?? '—'}</span></> },
          { key: 'arrow', label: '', className: 'w-6', render: () => <ArrowLeftRight className="h-3 w-3 text-slate-300" /> },
          { key: 'b', label: file2Name, render: p => <><span className="text-slate-800">{p.file2_name || '—'}</span> <span className="font-mono text-slate-400 ml-1">{p.file2_id ?? '—'}</span></> },
          {
            key: 'how', label: 'Match', className: 'w-56', render: p => (
              <span className="inline-flex items-center gap-1.5">
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${p.confident ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                  {p.confident ? 'Likely same' : 'Possible'}
                </span>
                <span className="text-slate-500 truncate" title={p.not_linked_because || ''}>{p.reason}{p.score != null && p.score < 100 ? ` · ${Math.round(p.score)}%` : ''}</span>
              </span>
            ),
          },
        ]}
      />
    </div>
  );
}

function SectionHeading({ title, subtitle, children }) {
  return (
    <div className="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </div>
  );
}

// ─── Severity config ──────────────────────────────────────────────────────────
const SEV_CONFIG = {
  critical: { bar: 'bg-red-500', badge: 'bg-red-100 text-red-700 border-red-200', card: 'border-red-200 bg-red-50/40', icon: '⚠', label: 'Critical' },
  high: { bar: 'bg-orange-500', badge: 'bg-orange-100 text-orange-700 border-orange-200', card: 'border-orange-200 bg-orange-50/40', icon: '⚡', label: 'High' },
  medium: { bar: 'bg-yellow-400', badge: 'bg-yellow-100 text-yellow-700 border-yellow-200', card: 'border-yellow-200 bg-yellow-50/40', icon: '◈', label: 'Medium' },
  low: { bar: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-700 border-emerald-200', card: 'border-emerald-200 bg-emerald-50/40', icon: '✓', label: 'Low' },
};

const RISK_BANNER = {
  critical: 'bg-red-600',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-emerald-500',
  unknown: 'bg-slate-400',
};

const CATEGORY_LABELS = {
  net_pay: 'Net Pay',
  paye: 'PAYE / Tax',
  ssnit: 'SSNIT',
  provident_fund: 'Provident Fund',
  allowances: 'Allowances',
  presence: 'Presence',
  duplicates: 'Duplicates',
  names: 'Names',
  account_numbers: 'Account No.',
  salary: 'Salary',
  cross_field: 'Cross-Field',
  data_quality: 'Data Quality',
};

function SeverityBadge({ severity }) {
  const cfg = SEV_CONFIG[severity?.toLowerCase()] || SEV_CONFIG.low;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${cfg.badge}`}>
      <span>{cfg.icon}</span>{cfg.label}
    </span>
  );
}

function FindingCard({ finding, index }) {
  const [open, setOpen] = useState(false);
  const cfg = SEV_CONFIG[finding.severity?.toLowerCase()] || SEV_CONFIG.low;
  const catLabel = CATEGORY_LABELS[finding.category] || (finding.category || 'Finding');

  return (
    <div className={`rounded-xl border ${cfg.card} overflow-hidden transition-shadow hover:shadow-sm`}>
      {/* colour bar */}
      <div className={`h-1 w-full ${cfg.bar}`} />
      <div className="p-4 space-y-2">
        {/* header row */}
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[10px] font-semibold uppercase tracking-widest text-slate-400 bg-slate-100 rounded px-1.5 py-0.5">
              #{index + 1}
            </span>
            <span className="text-[11px] font-medium text-slate-500 bg-white/80 border border-slate-200 rounded-full px-2 py-0.5">
              {catLabel}
            </span>
            {finding.affected_count > 0 && (
              <span className="text-[11px] text-slate-400">{finding.affected_count} affected</span>
            )}
          </div>
          <SeverityBadge severity={finding.severity} />
        </div>

        {/* finding text */}
        <p className="text-sm text-slate-800 leading-relaxed">{finding.finding}</p>

        {/* recommended action */}
        {finding.recommended_action && (
          <div className="flex items-start gap-2 rounded-lg bg-white/60 border border-slate-200 px-3 py-2">
            <span className="text-blue-500 mt-0.5 flex-shrink-0 text-xs font-bold">→</span>
            <p className="text-xs text-slate-700 leading-relaxed">{finding.recommended_action}</p>
          </div>
        )}

        {/* collapsible evidence */}
        {finding.evidence && (
          <button
            type="button"
            onClick={() => setOpen(o => !o)}
            className="text-[11px] text-slate-400 hover:text-slate-600 flex items-center gap-1 transition-colors"
          >
            <span>{open ? '▾' : '▸'}</span> Evidence
          </button>
        )}
        {open && finding.evidence && (
          <div className="rounded-lg bg-slate-900 px-3 py-2 mt-1">
            <p className="text-[11px] text-slate-300 font-mono leading-relaxed whitespace-pre-wrap break-all">
              {finding.evidence}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function StatutoryGrid({ compliance }) {
  if (!compliance) return null;
  const checks = [
    { key: 'ssnit_ok', label: 'SSNIT' },
    { key: 'paye_ok', label: 'PAYE' },
    { key: 'net_pay_ok', label: 'Net Pay' },
    { key: 'ssf_ok', label: 'SSF' },
  ];
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {checks.map(({ key, label }) => {
          const val = compliance[key];
          const status = val === true ? 'ok' : val === false ? 'fail' : 'unknown';
          const cls = {
            ok: 'bg-emerald-50 border-emerald-200 text-emerald-700',
            fail: 'bg-red-50 border-red-200 text-red-700',
            unknown: 'bg-slate-50 border-slate-200 text-slate-500',
          }[status];
          const icon = { ok: '✓', fail: '✗', unknown: '—' }[status];
          return (
            <div key={key} className={`rounded-lg border p-2 text-center ${cls}`}>
              <div className="text-lg font-bold">{icon}</div>
              <div className="text-[11px] font-medium uppercase tracking-wide mt-0.5">{label}</div>
            </div>
          );
        })}
      </div>
      {compliance.notes && (
        <p className="text-[11px] text-slate-500 italic">{compliance.notes}</p>
      )}
    </div>
  );
}

function AIAuditPanel({ audit }) {
  const [activeTab, setActiveTab] = useState('findings');
  if (!audit) return null;

  const risk = String(audit.risk_level || 'unknown').toLowerCase();
  const riskBanner = RISK_BANNER[risk] || RISK_BANNER.unknown;
  const findings = audit.key_findings || [];
  const severityOrder = ['critical', 'high', 'medium', 'low'];
  const sorted = [...findings].sort((a, b) => {
    const ai = severityOrder.indexOf(String(a.severity || '').toLowerCase());
    const bi = severityOrder.indexOf(String(b.severity || '').toLowerCase());
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  const sevCounts = findings.reduce((acc, f) => {
    const s = String(f.severity || 'low').toLowerCase();
    acc[s] = (acc[s] || 0) + 1;
    return acc;
  }, {});

  const tabs = [
    { id: 'findings', label: `Findings (${findings.length})` },
    { id: 'statutory', label: 'Statutory' },
    { id: 'actions', label: `Actions (${(audit.recommended_actions || []).length})` },
  ];

  return (
    <div className="card overflow-hidden">
      {/* risk banner */}
      <div className={`${riskBanner} px-5 py-3 flex items-center justify-between gap-3 flex-wrap`}>
        <div className="flex items-center gap-3">
          <div>
            <p className="text-xs font-semibold text-white/80 uppercase tracking-widest">AI Payroll Audit</p>
            <p className="text-white font-semibold text-sm mt-0.5">
              Risk Level: {risk.charAt(0).toUpperCase() + risk.slice(1)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {sevCounts.critical > 0 && <span className="bg-white/20 text-white text-xs font-semibold rounded-full px-2 py-0.5">{sevCounts.critical} critical</span>}
          {sevCounts.high > 0 && <span className="bg-white/20 text-white text-xs font-semibold rounded-full px-2 py-0.5">{sevCounts.high} high</span>}
          {sevCounts.medium > 0 && <span className="bg-white/20 text-white text-xs font-semibold rounded-full px-2 py-0.5">{sevCounts.medium} medium</span>}
          {sevCounts.low > 0 && <span className="bg-white/20 text-white text-xs font-semibold rounded-full px-2 py-0.5">{sevCounts.low} low</span>}
          {audit.chunks_total > 0 && (
            <span className="bg-white/10 text-white/80 text-xs rounded-full px-2 py-0.5">
              {audit.chunks_processed}/{audit.chunks_total} AI chunks
              {audit.chunks_with_fallback > 0 ? ` (${audit.chunks_with_fallback} fallback)` : ''}
            </span>
          )}
        </div>
      </div>

      <div className="p-5 space-y-4">
        {/* model + availability */}
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-slate-500">
            {audit.available ? `Model: ${audit.model}` : `AI unavailable — ${audit.model}`}
          </span>
          {!audit.available && (
            <span className="badge badge-yellow">Deterministic fallback active</span>
          )}
        </div>

        {/* warning box */}
        {audit.warning && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <p className="font-medium mb-0.5">AI layer note</p>
            <p>{audit.warning}</p>
          </div>
        )}

        {/* executive summary */}
        {audit.executive_summary && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-slate-400 mb-1.5">Executive Summary</p>
            <p className="text-sm text-slate-800 leading-relaxed">{audit.executive_summary}</p>
          </div>
        )}

        {/* tab bar */}
        <div className="flex rounded-lg border border-slate-200 overflow-hidden w-fit bg-slate-50 p-0.5 gap-0.5">
          {tabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-1.5 rounded text-xs font-medium transition-all ${activeTab === tab.id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700 hover:bg-white/60'
                }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* findings tab */}
        {activeTab === 'findings' && (
          <div className="space-y-3">
            {sorted.length === 0 ? (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-4 text-center">
                <p className="text-2xl mb-1">✓</p>
                <p className="text-sm font-semibold text-emerald-800">No issues found</p>
                <p className="text-xs text-emerald-600 mt-0.5">All deterministic checks passed.</p>
              </div>
            ) : (
              sorted.map((finding, index) => (
                <FindingCard key={`${finding.category}-${index}`} finding={finding} index={index} />
              ))
            )}
          </div>
        )}

        {/* statutory compliance tab */}
        {activeTab === 'statutory' && (
          <StatutoryGrid compliance={audit.statutory_compliance} />
        )}

        {/* recommended actions tab */}
        {activeTab === 'actions' && (
          <div className="space-y-2">
            {(audit.recommended_actions || []).length === 0 ? (
              <p className="text-sm text-slate-500">No specific actions recommended.</p>
            ) : (
              (audit.recommended_actions || []).map((action, i) => (
                <div key={i} className="flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <span className="flex-shrink-0 w-5 h-5 rounded-full bg-blue-100 text-blue-700 text-[11px] font-bold flex items-center justify-center mt-0.5">
                    {i + 1}
                  </span>
                  <p className="text-sm text-slate-700 leading-relaxed">{action}</p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Column classification override panel ────────────────────────────────────

const CATEGORY_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'earnings', label: 'Earnings' },
  { value: 'allowances', label: 'Allowance' },
  { value: 'statutory_deductions', label: 'Statutory Deduction' },
  { value: 'non_statutory_deductions', label: 'Non-Statutory Deduction' },
  { value: 'deductions', label: 'Deduction (Unclassified)' },
  { value: 'identity', label: 'Identity' },
];

const CAT_PILL = {
  earnings: 'bg-blue-100 text-blue-700',
  allowances: 'bg-emerald-100 text-emerald-700',
  statutory_deductions: 'bg-rose-100 text-rose-700',
  non_statutory_deductions: 'bg-orange-100 text-orange-700',
  deductions: 'bg-red-100 text-red-700',
  identity: 'bg-slate-100 text-slate-600',
  auto: 'bg-slate-100 text-slate-500',
};

const CAT_DOT = {
  earnings: 'bg-blue-500',
  allowances: 'bg-emerald-500',
  statutory_deductions: 'bg-rose-500',
  non_statutory_deductions: 'bg-orange-500',
  deductions: 'bg-red-500',
  identity: 'bg-slate-400',
  auto: 'bg-slate-300',
};
const CAT_LABEL = {
  earnings: 'Earnings',
  allowances: 'Allowances',
  statutory_deductions: 'Statutory',
  non_statutory_deductions: 'Non-statutory',
  deductions: 'Deductions',
  identity: 'Identity',
  auto: 'Other',
};

// A small dropdown menu that closes on an outside click or Escape.
function MenuButton({ label, children, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(o => !o)} className="btn btn-secondary text-xs inline-flex items-center gap-1.5">
        {label} <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          className={`absolute z-30 mt-1 min-w-[15rem] rounded-lg border border-slate-200 bg-white py-1 shadow-lg ${align === 'right' ? 'right-0' : 'left-0'}`}
          onClick={() => setOpen(false)}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function MenuItem({ onClick, disabled, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="w-full text-left px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-white inline-flex items-center gap-2"
    >
      {children}
    </button>
  );
}

function ColumnClassificationPanel({
  mappings = [],
  file1Columns = [],
  file2Columns = [],
  onChangeCategoryOverride,
  onChangeThreshold,
  onChangeFile1Column,
  onChangeFile2Column,
  onChangeFieldLabel,
  onRemoveMapping,
  onAddMapping,
  onResetMappings,
}) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-500 leading-relaxed">
        Verify and adjust auto-detected field mappings below. You can change which columns map to each field label, select categories, unassign incorrect matches, or add new field pairs before running your audit.
      </p>

      <div className="rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="text-left px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide w-1/4">Field Label</th>
                <th className="text-left px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide w-1/4">File 1 Column</th>
                <th className="text-left px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide w-1/4">File 2 Column</th>
                <th className="text-left px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide">Category</th>
                <th className="text-left px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide w-24">Threshold</th>
                <th className="text-center px-2 py-2 text-xs font-semibold text-slate-500 uppercase tracking-wide w-10"></th>
              </tr>
            </thead>
            <tbody>
              {mappings.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-xs text-slate-400 italic">
                    No field mappings configured. Click "+ Add Field Mapping" below to manually add a pair.
                  </td>
                </tr>
              ) : (
                mappings.map((m, i) => {
                  const currentCategory = m.category || 'auto';
                  const f1Options = m.file1 && !file1Columns.includes(m.file1)
                    ? [m.file1, ...file1Columns]
                    : file1Columns;
                  const f2Options = m.file2 && !file2Columns.includes(m.file2)
                    ? [m.file2, ...file2Columns]
                    : file2Columns;

                  return (
                    <tr key={i} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/50 transition-colors">
                      <td className="px-3 py-2">
                        <input
                          type="text"
                          value={m.label || ''}
                          onChange={e => onChangeFieldLabel && onChangeFieldLabel(i, e.target.value)}
                          placeholder="Field Label"
                          className="input text-xs py-1 w-full font-medium text-slate-800"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={m.file1 || ''}
                          onChange={e => onChangeFile1Column && onChangeFile1Column(i, e.target.value)}
                          className="input text-xs py-1 w-full font-mono bg-white text-slate-700"
                        >
                          <option value="">— Unmatched —</option>
                          {f1Options.map(col => (
                            <option key={col} value={col}>{col}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={m.file2 || ''}
                          onChange={e => onChangeFile2Column && onChangeFile2Column(i, e.target.value)}
                          className="input text-xs py-1 w-full font-mono bg-white text-slate-700"
                        >
                          <option value="">— Unmatched —</option>
                          {f2Options.map(col => (
                            <option key={col} value={col}>{col}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={currentCategory}
                          onChange={e => onChangeCategoryOverride && onChangeCategoryOverride(i, e.target.value)}
                          className={`text-xs font-medium rounded-full px-2 py-1 border-0 outline-none cursor-pointer ${CAT_PILL[currentCategory] || CAT_PILL.auto} appearance-none pr-5 w-full`}
                          style={{ backgroundImage: 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'10\' height=\'6\'%3E%3Cpath fill=\'%23888\' d=\'M0 0l5 6 5-6z\'/%3E%3C/svg%3E")', backgroundRepeat: 'no-repeat', backgroundPosition: 'right 0.35rem center' }}
                        >
                          {CATEGORY_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        {['currency', 'number', 'numeric'].includes(m.type || 'currency') ? (
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={m.threshold ?? ''}
                            onChange={e => onChangeThreshold && onChangeThreshold(i, e.target.value)}
                            placeholder="Global"
                            className="input w-full text-xs py-1"
                          />
                        ) : (
                          <span className="text-xs text-slate-400">N/A</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-center">
                        <button
                          type="button"
                          onClick={() => onRemoveMapping && onRemoveMapping(i)}
                          title="Remove this mapping"
                          className="h-6 w-6 rounded hover:bg-rose-50 text-slate-400 hover:text-rose-600 text-xs inline-flex items-center justify-center transition-colors"
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
        <button
          type="button"
          onClick={onAddMapping}
          className="btn btn-secondary text-xs py-1 px-3 flex items-center gap-1.5"
        >
          <span>+</span> Add Field Mapping
        </button>
        {onResetMappings && (
          <button
            type="button"
            onClick={onResetMappings}
            className="text-xs text-slate-500 hover:text-slate-700 font-medium flex items-center gap-1"
          >
            <span>↻</span> Reset to Defaults
          </button>
        )}
      </div>
    </div>
  );
}

// One quiet line explaining how employees were matched. Only an automatic switch of the
// ID columns is highlighted, because that is the one case the user did not choose.
function MatchDetails({ matching, names }) {
  if (!matching && !names?.file1 && !names?.file2) return null;
  const hasNames = names?.file1 && names?.file2;
  const chip = 'inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs text-slate-500';

  return (
    <div className="space-y-2">
      {matching?.auto_selected && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Employees were matched on <strong>{matching.id_col1}</strong> and <strong>{matching.id_col2}</strong> instead of
          the selected {matching.requested_id_col1} and {matching.requested_id_col2}, because they gave a better overlap.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {matching && (
          <span className={chip} title={`${formatNumber(matching.valid_ids_file1 || 0)} valid IDs in the first file, ${formatNumber(matching.valid_ids_file2 || 0)} in the second`}>
            <Key className="h-3.5 w-3.5 text-slate-400" />
            <span className="font-medium text-slate-800">{matching.id_col1}</span>
            <ArrowLeftRight className="h-3 w-3 text-slate-300" />
            <span className="font-medium text-slate-800">{matching.id_col2}</span>
            <span className="mx-1 h-3 w-px bg-slate-200" />
            <span className="tabular-nums"><span className="font-medium text-slate-700">{formatNumber(matching.overlap || 0)}</span> IDs in both files</span>
          </span>
        )}
        {(names?.file1 || names?.file2) && (hasNames ? (
          <span className={chip} title="Reordered names and added middle names are not treated as mismatches.">
            <User className="h-3.5 w-3.5 text-slate-400" />
            <span className="font-medium text-slate-800">{names.file1.trim()}</span>
            <ArrowLeftRight className="h-3 w-3 text-slate-300" />
            <span className="font-medium text-slate-800">{names.file2.trim()}</span>
          </span>
        ) : (
          <span className={`${chip} border-amber-200 bg-amber-50 text-amber-800`}>
            <User className="h-3.5 w-3.5" /> Names not checked — no name column selected
          </span>
        ))}
      </div>
    </div>
  );
}

// ─── Audit type card selector ─────────────────────────────────────────────────
const AUDIT_TYPES = [
  { value: 'full', label: 'Full Payroll Audit', short: 'Full payroll', description: 'All mapped payroll fields — earnings, allowances and deductions.', accent: 'blue' },
  { value: 'allowances', label: 'Allowances Audit', short: 'Allowances', description: 'Allowance columns only.', accent: 'emerald' },
  { value: 'deductions', label: 'Deductions Audit', short: 'Deductions', description: 'Deduction and tax columns only.', accent: 'violet' },
];

// One-line switch between audit types; the description shows as a tooltip.
function AuditTypeSwitch({ value, onChange }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs font-medium">
      {AUDIT_TYPES.map(opt => (
        <button
          key={opt.value}
          type="button"
          title={opt.description}
          onClick={() => onChange(opt.value)}
          className={`px-3 py-1.5 rounded-md transition-colors ${value === opt.value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
        >
          {opt.short}
        </button>
      ))}
    </div>
  );
}

// ─── Undetected Columns panel ─────────────────────────────────────────────────

const UNDETECTED_CAT_OPTIONS = [
  { value: 'allowances', label: 'Allowance' },
  { value: 'statutory_deductions', label: 'Statutory Deduction' },
  { value: 'non_statutory_deductions', label: 'Non-Statutory Deduction' },
  { value: 'deductions', label: 'Deduction (Unclassified)' },
  { value: 'earnings', label: 'Earning' },
  { value: 'identity', label: 'Identity' },
  { value: 'other', label: 'Other' },
];

function UndetectedColumnsPanel({ rows, onChange, onAddToAudit, onSaveToConfig, saving }) {
  // Collapsed by default: most of these are columns that exist in only one file and are
  // not needed for the audit, so an open list just pushes "Start Audit" off the screen.
  const [isExpanded, setIsExpanded] = useState(false);

  if (!rows || rows.length === 0) return null;

  const anySelected = rows.some(r => r.include);

  return (
    <div className={`rounded-xl border p-4 space-y-3 ${isExpanded ? 'border-amber-200 bg-amber-50/60' : 'border-slate-200 bg-white'}`}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setIsExpanded(value => !value)}
          aria-expanded={isExpanded}
          className="text-left text-xs text-slate-600"
        >
          <span className="font-semibold text-slate-800">{rows.length} column{rows.length === 1 ? '' : 's'} not matched automatically.</span>{' '}
          <span className="text-blue-600 hover:text-blue-800 font-medium">
            {isExpanded ? '▾ Hide' : '▸ Review and add to the audit'}
          </span>
        </button>
        {isExpanded && (
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              disabled={!anySelected}
              onClick={onAddToAudit}
              className="btn btn-secondary text-xs disabled:opacity-40"
            >
              Add selected to audit
            </button>
            <button
              type="button"
              disabled={!anySelected || saving}
              onClick={onSaveToConfig}
              className="btn btn-primary text-xs disabled:opacity-40"
            >
              {saving ? 'Saving…' : 'Save selected to config'}
            </button>
          </div>
        )}
      </div>

      {isExpanded && (
        <>
          <p className="text-xs text-amber-700">
            These columns were not automatically recognized. Select and classify the ones you
            want to include in the audit, then add them or save to config for future auto-detection.
          </p>
          <div className="rounded-xl border border-amber-200 overflow-hidden bg-white">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-amber-50 border-b border-amber-200">
                  <th className="px-3 py-2 w-8">
                    <input
                      type="checkbox"
                      title="Select all"
                      checked={rows.length > 0 && rows.every(r => r.include)}
                      onChange={e => rows.forEach((_, i) => onChange(i, 'include', e.target.checked))}
                      className="rounded border-slate-300"
                    />
                  </th>
                  <th className="text-left px-3 py-2 text-xs font-semibold text-amber-700 uppercase tracking-wide">File 1 Column</th>
                  <th className="text-left px-3 py-2 text-xs font-semibold text-amber-700 uppercase tracking-wide hidden sm:table-cell">File 2 Column</th>
                  <th className="text-left px-3 py-2 text-xs font-semibold text-amber-700 uppercase tracking-wide">Label</th>
                  <th className="text-left px-3 py-2 text-xs font-semibold text-amber-700 uppercase tracking-wide">Category</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={i} className={`border-b border-amber-100 last:border-0 ${row.include ? 'bg-amber-50/40' : 'hover:bg-slate-50/40'}`}>
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={row.include}
                        onChange={e => onChange(i, 'include', e.target.checked)}
                        className="rounded border-slate-300"
                      />
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-700 font-medium">{row.col1 || <span className="text-slate-400 italic">—</span>}</td>
                    <td className="px-3 py-2 text-xs text-slate-500 hidden sm:table-cell">
                      <input
                        type="text"
                        value={row.col2}
                        onChange={e => onChange(i, 'col2', e.target.value)}
                        placeholder="File 2 column name"
                        className="input text-xs py-0.5 w-full"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <input
                        type="text"
                        value={row.label}
                        onChange={e => onChange(i, 'label', e.target.value)}
                        className="input text-xs py-0.5 w-full"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <select
                        value={row.category}
                        onChange={e => onChange(i, 'category', e.target.value)}
                        className={`text-xs font-medium rounded-full px-2 py-0.5 border-0 outline-none cursor-pointer ${CAT_PILL[row.category] || CAT_PILL.auto} appearance-none pr-5`}
                        style={{ backgroundImage: 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'10\' height=\'6\'%3E%3Cpath fill=\'%23888\' d=\'M0 0l5 6 5-6z\'/%3E%3C/svg%3E")', backgroundRepeat: 'no-repeat', backgroundPosition: 'right 0.35rem center' }}
                      >
                        {UNDETECTED_CAT_OPTIONS.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// ─── Column Definitions Manager modal ─────────────────────────────────────────

function ColumnDefsManagerModal({ entries, onClose, onSaveEntry, onReplaceAll }) {
  const [localEntries, setLocalEntries] = useState(() =>
    (entries || []).map(e => ({ ...e, _aliasText: (e.aliases || []).join(', ') }))
  );
  const [newEntry, setNewEntry] = useState({ label: '', aliases: '', category: 'allowances', type: 'currency' });
  const [saving, setSaving] = useState(false);

  function updateLocal(i, field, value) {
    setLocalEntries(prev => prev.map((e, idx) => idx === i ? { ...e, [field]: value } : e));
  }

  async function handleSaveAll() {
    setSaving(true);
    try {
      const cleaned = localEntries.map(e => ({
        label: e.label,
        aliases: e._aliasText.split(',').map(a => a.trim()).filter(Boolean),
        category: e.category,
        type: e.type || 'currency',
      }));
      await onReplaceAll({ version: '1.0', entries: cleaned });
      toast.success('Column definitions saved');
      onClose();
    } catch {
      toast.error('Failed to save definitions');
    } finally {
      setSaving(false);
    }
  }

  async function handleAddNew() {
    if (!newEntry.label.trim()) { toast.error('Label is required'); return; }
    setSaving(true);
    try {
      await onSaveEntry({
        label: newEntry.label.trim(),
        aliases: newEntry.aliases.split(',').map(a => a.trim()).filter(Boolean),
        category: newEntry.category,
        type: newEntry.type,
      });
      setLocalEntries(prev => [
        ...prev,
        { label: newEntry.label.trim(), _aliasText: newEntry.aliases, category: newEntry.category, type: newEntry.type },
      ]);
      setNewEntry({ label: '', aliases: '', category: 'allowances', type: 'currency' });
      toast.success('Entry added');
    } catch {
      toast.error('Failed to add entry');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-16 px-4 bg-black/40" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Column Definitions</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Edit aliases and categories for any column. Changes are saved to <code className="bg-slate-100 px-1 rounded">column_definitions.json</code>.
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl leading-none">✕</button>
        </div>

        {/* Table */}
        <div className="overflow-y-auto flex-1 p-4 space-y-4">
          {/* Add new */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4 space-y-3">
            <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide">Add New Entry</p>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <input
                type="text" placeholder="Label" value={newEntry.label}
                onChange={e => setNewEntry(p => ({ ...p, label: e.target.value }))}
                className="input text-xs"
              />
              <input
                type="text" placeholder="Aliases (comma separated)" value={newEntry.aliases}
                onChange={e => setNewEntry(p => ({ ...p, aliases: e.target.value }))}
                className="input text-xs sm:col-span-2"
              />
              <select
                value={newEntry.category}
                onChange={e => setNewEntry(p => ({ ...p, category: e.target.value }))}
                className="input text-xs"
              >
                {UNDETECTED_CAT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <button type="button" onClick={handleAddNew} disabled={saving} className="btn btn-primary text-xs">Add entry</button>
          </div>

          {/* Existing entries */}
          <div className="rounded-xl border border-slate-200 overflow-hidden">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200">
                  <th className="text-left px-3 py-2 font-semibold text-slate-500 uppercase tracking-wide w-40">Label</th>
                  <th className="text-left px-3 py-2 font-semibold text-slate-500 uppercase tracking-wide">Aliases (comma separated)</th>
                  <th className="text-left px-3 py-2 font-semibold text-slate-500 uppercase tracking-wide w-28">Category</th>
                </tr>
              </thead>
              <tbody>
                {localEntries.map((e, i) => (
                  <tr key={i} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/50">
                    <td className="px-3 py-1.5">
                      <input type="text" value={e.label} onChange={ev => updateLocal(i, 'label', ev.target.value)} className="input text-xs py-0.5 w-full" />
                    </td>
                    <td className="px-3 py-1.5">
                      <input type="text" value={e._aliasText} onChange={ev => updateLocal(i, '_aliasText', ev.target.value)} className="input text-xs py-0.5 w-full" />
                    </td>
                    <td className="px-3 py-1.5">
                      <select value={e.category} onChange={ev => updateLocal(i, 'category', ev.target.value)} className="input text-xs py-0.5 w-full">
                        {UNDETECTED_CAT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-slate-200 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn btn-secondary text-xs">Cancel</button>
          <button type="button" onClick={handleSaveAll} disabled={saving} className="btn btn-primary text-xs">
            {saving ? 'Saving…' : 'Save all changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Employee Investigation modal ─────────────────────────────────────────────

const RISK_BADGE_CLASSES = {
  low: 'bg-emerald-100 border-emerald-200 text-emerald-800',
  medium: 'bg-amber-100 border-amber-200 text-amber-800',
  high: 'bg-orange-100 border-orange-200 text-orange-800',
  critical: 'bg-rose-100 border-rose-200 text-rose-800',
  unknown: 'bg-slate-100 border-slate-200 text-slate-700',
};

function EmployeeRowTable({ label, row }) {
  if (!row) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-500 italic">
        No row found in {label}.
      </div>
    );
  }
  const entries = Object.entries(row);
  return (
    <div className="rounded-xl border border-slate-200 overflow-hidden">
      <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700">{label}</div>
      <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
        {entries.map(([key, value]) => (
          <div key={key} className="flex justify-between gap-3 px-3 py-1.5 text-xs">
            <span className="text-slate-500 font-medium">{key}</span>
            <span className="text-slate-900 font-mono text-right">{value === null || value === undefined || value === '' ? '-' : String(value)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// Issue type filter. "All …" options cover every type in their group, so "All deductions"
// includes statutory, non-statutory and unspecified deduction changes.
const DEDUCTION_TYPES = ['statutory_deduction_change', 'non_statutory_deduction_change', 'deduction_change'];
const PAY_TYPES = ['basic_salary_change', 'annual_salary_change', 'take_home_change', 'salary_change'];
const ISSUE_TYPE_FILTER_GROUPS = [
  { label: 'Allowances', options: [{ value: 'allowance_change', label: 'Allowance changes', types: ['allowance_change'] }] },
  {
    label: 'Deductions',
    options: [
      { value: 'group:deductions', label: 'All deductions', types: DEDUCTION_TYPES },
      { value: 'statutory_deduction_change', label: 'Statutory (SSF, tier 2, income tax)', types: ['statutory_deduction_change'] },
      { value: 'non_statutory_deduction_change', label: 'Non-statutory (PF, loans, welfare)', types: ['non_statutory_deduction_change'] },
      { value: 'deduction_change', label: 'Other deductions and totals', types: ['deduction_change'] },
    ],
  },
  {
    label: 'Pay',
    options: [
      { value: 'group:pay', label: 'All pay changes', types: PAY_TYPES },
      { value: 'basic_salary_change', label: 'Basic salary', types: ['basic_salary_change'] },
      { value: 'annual_salary_change', label: 'Annual salary', types: ['annual_salary_change'] },
      { value: 'take_home_change', label: 'Take home / net pay', types: ['take_home_change'] },
      { value: 'salary_change', label: 'Other pay (gross, taxable)', types: ['salary_change'] },
    ],
  },
  {
    label: 'Employee',
    options: [
      { value: 'rank_change', label: 'Rank / grade', types: ['rank_change'] },
      { value: 'branch_change', label: 'Branch', types: ['branch_change'] },
      { value: 'potential_new_hire', label: 'New hires', types: ['potential_new_hire'] },
      { value: 'potential_resignation', label: 'Resignations', types: ['potential_resignation'] },
      { value: 'possible_name_match', label: 'Possible same employee (similar name)', types: ['possible_name_match'] },
    ],
  },
  { label: 'Other', options: [{ value: 'field_mismatch', label: 'Other field mismatches', types: ['field_mismatch'] }] },
];
const ISSUE_TYPE_FILTER_TYPES = Object.fromEntries(
  ISSUE_TYPE_FILTER_GROUPS.flatMap(group => group.options.map(option => [option.value, option.types])),
);

function issueMatchesTypeFilter(issue, filterValue) {
  const types = ISSUE_TYPE_FILTER_TYPES[filterValue];
  return types ? types.includes(issue.issue_type) : issue.issue_type === filterValue;
}

const GENERIC_EXPLANATION = /^.+ (changed by [-+]?[\d,]+(\.\d+)?|differs between .+ and .+)\.$/;

function issueNote(issue) {
  const text = String(issue?.explanation || '').trim();
  return GENERIC_EXPLANATION.test(text) ? '' : text;
}

const DECISION_TEXT = {
  approved: 'text-emerald-700',
  rejected: 'text-rose-700',
  ignored: 'text-slate-500',
};

const STATUS_BADGE = {
  open: 'bg-blue-50 text-blue-700',
  approved: 'bg-emerald-50 text-emerald-700',
  rejected: 'bg-rose-50 text-rose-700',
  ignored: 'bg-slate-100 text-slate-600',
};

function formatIssueName(value) {
  return String(value || 'Issue')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, character => character.toUpperCase());
}

function getInvestigationColumnName(issue) {
  const source = issue?.source || {};
  const file1Column = source.file1_column || '';
  const file2Column = source.file2_column || '';
  if (file1Column && file2Column && file1Column !== file2Column) {
    return `${file1Column} / ${file2Column}`;
  }
  return file1Column || file2Column || issue?.field || 'Issue';
}

function formatFileHeader(value) {
  const filename = String(value || 'File')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (filename.length <= 22) return filename;
  const words = filename.split(' ').filter(Boolean);
  if (words.length > 1) return words.map(word => word[0]).join('').toUpperCase();
  return `${filename.slice(0, 19)}...`;
}

// Every allowance (or deduction) of one employee side by side across both files, with totals,
// and — when a breakdown of File 1 was chosen — the breakdown amounts and what they point to.
function ComponentComparison({ data, focusGroup, hasBreakdown }) {
  const defaultGroup = focusGroup || data?.issue_groups?.[0] || 'allowances';
  const [group, setGroup] = useState(defaultGroup);
  useEffect(() => { setGroup(defaultGroup); }, [data?.employee_id, defaultGroup]);

  const groups = data?.components;
  if (!groups) return null;
  const current = groups[group] || { rows: [], file1: {}, file2: {} };
  const breakdown = data.breakdown;
  const trace = breakdown?.found ? breakdown[group] : null;
  const showBreakdown = !!trace;
  const file1Name = data.file1_label || 'File 1';
  const file2Name = data.file2_label || 'File 2';

  // Breakdown amounts line up with File 2's columns; items with no File 2 column get their own row.
  const breakdownByFile2 = new Map();
  const breakdownOnly = [];
  for (const item of trace?.items || []) {
    if (item.file2_column) breakdownByFile2.set(item.file2_column, item);
    else if (item.breakdown_column) breakdownOnly.push(item);
  }

  // The audit's tolerance: smaller differences are shown, but greyed like no difference.
  const tolerance = Number.isFinite(Number(data.tolerance)) ? Number(data.tolerance) : DEFAULT_TOLERANCE;
  const amount = value => (value === null || value === undefined ? '—' : formatCurrency(value));
  const diffCell = value => {
    if (value === null || value === undefined) return <span className="text-slate-300">—</span>;
    if (Math.abs(value) < 0.005) return <span className="text-slate-400">0.00</span>;
    if (!exceedsTolerance(value, tolerance)) {
      return <span className="text-slate-400" title={`Within the ${formatCurrency(tolerance)} tolerance`}>{value > 0 ? '+' : ''}{formatCurrency(value)}</span>;
    }
    return <span className={value > 0 ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>{value > 0 ? '+' : ''}{formatCurrency(value)}</span>;
  };
  const addsUpNote = (side, name) => side?.adds_up === false && side.stated_total && (
    <p className="text-[11px] text-amber-700">
      {name}: the items add up to {formatCurrency(side.component_sum)}, but its {side.stated_total.column.trim()} column says {formatCurrency(side.stated_total.value)}.
    </p>
  );

  return (
    <div className="rounded-xl border border-slate-200 overflow-hidden">
      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-700">Allowances and deductions, item by item</p>
        <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-medium">
          {['allowances', 'deductions'].map(name => (
            <button
              key={name}
              type="button"
              onClick={() => setGroup(name)}
              className={`px-2.5 py-1 rounded-md capitalize transition-colors ${group === name ? 'bg-slate-900 text-white' : 'text-slate-500 hover:text-slate-800'}`}
            >
              {name}
              {data.issue_groups?.includes(name) && <span className={`ml-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle ${group === name ? 'bg-amber-300' : 'bg-amber-500'}`} title="Has flagged differences" />}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] text-slate-500 border-b border-slate-100">
              <th className="px-4 py-2 font-medium">Item</th>
              <th className="px-3 py-2 font-medium text-right">{file1Name}</th>
              <th className="px-3 py-2 font-medium text-right">{file2Name}</th>
              <th className="px-3 py-2 font-medium text-right">Difference</th>
              {showBreakdown && <th className="px-4 py-2 font-medium text-right bg-violet-50/60">Breakdown</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {current.rows.map((row, index) => {
              const label = row.file1_column && row.file2_column && row.file1_column.trim() !== row.file2_column.trim()
                ? `${row.file1_column.trim()} / ${row.file2_column.trim()}`
                : (row.file1_column || row.file2_column || '').trim();
              const bd = row.file2_column ? breakdownByFile2.get(row.file2_column) : null;
              const bdDiffers = bd && exceedsTolerance(bd.difference, tolerance) && !bd.is_subtotal;
              return (
                <tr key={index} className={row.is_subtotal ? 'text-slate-400' : ''}>
                  <td className="px-4 py-1.5">
                    {label}
                    {row.is_subtotal && <span className="ml-1.5 text-[10px]" title="Equals other items added together, so it is not counted in the total">(repeats other items, not counted)</span>}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{row.file1_column ? amount(row.file1_value) : <span className="text-slate-300">no column</span>}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{row.file2_column ? amount(row.file2_value) : <span className="text-slate-300">no column</span>}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{diffCell(row.difference)}</td>
                  {showBreakdown && (
                    <td className={`px-4 py-1.5 text-right font-mono tabular-nums bg-violet-50/40 ${bdDiffers ? 'text-violet-800 font-semibold' : ''}`}>
                      {bd ? amount(bd.breakdown_value) : <span className="text-slate-300">—</span>}
                    </td>
                  )}
                </tr>
              );
            })}
            {breakdownOnly.map((item, index) => (
              <tr key={`bd-${index}`}>
                <td className="px-4 py-1.5">{item.breakdown_column} <span className="text-[10px] text-violet-700">(only in breakdown)</span></td>
                <td className="px-3 py-1.5 text-right text-slate-300">—</td>
                <td className="px-3 py-1.5 text-right text-slate-300">no column</td>
                <td className="px-3 py-1.5 text-right text-slate-300">—</td>
                <td className="px-4 py-1.5 text-right font-mono tabular-nums bg-violet-50/40 text-violet-800 font-semibold">{amount(item.breakdown_value)}</td>
              </tr>
            ))}
            {current.rows.length === 0 && breakdownOnly.length === 0 && (
              <tr><td colSpan={showBreakdown ? 5 : 4} className="px-4 py-4 text-center text-slate-400">No {group} columns found for this employee.</td></tr>
            )}
          </tbody>
          <tfoot>
            <tr className="border-t border-slate-200 bg-slate-50 font-semibold text-slate-800">
              <td className="px-4 py-2">Total</td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">{amount(current.file1?.total)}</td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">{amount(current.file2?.total)}</td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">{diffCell(current.total_difference)}</td>
              {showBreakdown && <td className="px-4 py-2 text-right font-mono tabular-nums bg-violet-50/60">{amount(trace.breakdown_total)}</td>}
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="px-4 py-3 space-y-2 border-t border-slate-100">
        {addsUpNote(current.file1, file1Name)}
        {addsUpNote(current.file2, file2Name)}
        {hasBreakdown && breakdown && !breakdown.found && (
          <p className="text-[11px] text-slate-500">Breakdown: {breakdown.error || 'no row for this employee.'}</p>
        )}
        {trace && (
          <div className="rounded-lg bg-violet-50 border border-violet-100 px-3 py-2.5">
            <p className="text-[11px] font-semibold text-violet-900 mb-1">Where the difference is, according to the breakdown</p>
            <ul className="space-y-1 text-[11px] text-violet-950 list-disc pl-4">
              {trace.findings.map((finding, index) => <li key={index}>{finding}</li>)}
            </ul>
            {breakdown.duplicate_rows > 0 && (
              <p className="text-[10px] text-violet-700 mt-1.5">The breakdown has {breakdown.duplicate_rows + 1} rows for this employee; the first one was used.</p>
            )}
          </div>
        )}
        {!hasBreakdown && data.issue_groups?.includes(group) && (
          <p className="text-[11px] text-slate-500">
            To trace this further, choose an allowance &amp; deduction breakdown for {file1Name} in the audit setup and open the investigation again.
          </p>
        )}
      </div>
    </div>
  );
}

function EmployeeInvestigationModal({
  employeeIds,
  activeId,
  onSelectTab,
  bundles,
  issueFields,
  loadingIds,
  investigatingIds,
  onClose,
  onInvestigate,
  onInvestigateAll,
  onExportDifferences,
  exportingDifferences,
  focusGroup,
  hasBreakdown,
}) {
  const [selectedDifferenceName, setSelectedDifferenceName] = useState('');
  const data = bundles?.[activeId];
  const loading = loadingIds?.has(activeId);
  const investigating = investigatingIds?.has(activeId);
  const investigation = data?.investigation;
  const issues = data?.issues || [];
  const multiple = employeeIds.length > 1;
  const file1Header = formatFileHeader(data?.file1_label || 'File 1');
  const file2Header = formatFileHeader(data?.file2_label || 'File 2');

  // One row per flagged difference (never merged/summarized), across every selected employee.
  const investigationRows = useMemo(() => {
    const rows = [];
    for (const employeeId of employeeIds) {
      const bundle = bundles?.[employeeId];
      if (!bundle || bundle.error) continue;
      for (const issue of bundle.issues || []) {
        const source = issue.source || {};
        rows.push({ employeeId, bundle, issue, source, differenceName: getInvestigationColumnName(issue) });
      }
    }
    return rows;
  }, [bundles, employeeIds]);

  const differenceNameOptions = useMemo(() => {
    const names = new Set(investigationRows.map(row => row.differenceName).filter(Boolean));
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [investigationRows]);

  const filteredInvestigationRows = useMemo(() => {
    if (!selectedDifferenceName) return investigationRows;
    return investigationRows.filter(row => row.differenceName === selectedDifferenceName);
  }, [investigationRows, selectedDifferenceName]);

  useEffect(() => {
    if (selectedDifferenceName && !differenceNameOptions.includes(selectedDifferenceName)) {
      setSelectedDifferenceName('');
    }
  }, [differenceNameOptions, selectedDifferenceName]);

  function displayValue(value) {
    return value === null || value === undefined || value === '' ? '-' : String(value);
  }

  function differenceValue(issue) {
    return issue?.difference === null || issue?.difference === undefined ? '-' : String(issue.difference);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[calc(100vh-2rem)] max-h-[900px] flex flex-col overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">
              {multiple ? `Investigate ${employeeIds.length} employees` : `Investigate ${data?.employee_name || data?.employee_id || 'Employee'}`}
            </h2>
            {!multiple && data?.employee_id && (
              <p className="text-xs text-slate-500 mt-0.5">ID: {data.employee_id}</p>
            )}
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl leading-none">✕</button>
        </div>

        {multiple && (
          <div className="px-6 pt-3 pb-2 flex items-start justify-between gap-3 border-b border-slate-100 bg-slate-50/50 shrink-0">
            <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto flex-1 pr-2">
              {employeeIds.map(id => {
                const tabBundle = bundles?.[id];
                const isActive = id === activeId;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onSelectTab(id)}
                    className={`mb-1 px-3 py-1.5 rounded-t-lg text-xs font-semibold border-b-2 transition-colors ${isActive
                        ? 'border-indigo-500 text-indigo-700 bg-white'
                        : 'border-transparent text-slate-500 hover:text-slate-700'
                      }`}
                  >
                    {tabBundle?.employee_name || id}
                    {tabBundle?.investigation && (
                      <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-emerald-500 align-middle" />
                    )}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => onInvestigateAll(employeeIds)}
              disabled={employeeIds.every(id => investigatingIds?.has(id))}
              className="btn btn-primary text-xs disabled:opacity-40 whitespace-nowrap"
            >
              Investigate All
            </button>
            <button
              type="button"
              onClick={() => onExportDifferences(employeeIds, investigationRows.map(row => row.issue.id).filter(Boolean))}
              disabled={exportingDifferences || employeeIds.length === 0}
              className="btn btn-secondary text-xs disabled:opacity-40 whitespace-nowrap"
            >
              {exportingDifferences ? 'Preparing...' : 'Preview Detailed CSV'}
            </button>
          </div>
        )}

        {/* Each tab keeps its own bundle/investigation keyed by employee ID, so data never mixes between employees. */}
        <div className="overflow-y-auto flex-1 p-6 space-y-5 flex flex-col">
          {loading || !data ? (
            <div className="text-sm text-slate-500 italic">Loading employee data…</div>
          ) : data.error ? (
            <div className="text-sm text-rose-600 italic">Could not load data for this employee.</div>
          ) : (
            <>
              {/* Flagged issues */}
              <div className="order-1">
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">
                  Flagged differences ({issues.length})
                </p>
                {issues.length === 0 ? (
                  <p className="text-xs text-slate-500 italic">No flagged differences for this employee.</p>
                ) : (
                  <div className="space-y-1.5">
                    {issues.map(issue => {
                      const isInvestigating = issueFields?.includes(issue.field);
                      const hasDifference = issue.difference !== null && issue.difference !== undefined && !Number.isNaN(Number(issue.difference));
                      const diffValue = hasDifference ? Number(issue.difference) : 0;
                      return (
                        <div
                          key={issue.id}
                          className={`rounded-lg border px-3 py-2 text-xs flex items-center justify-between gap-3 ${isInvestigating
                              ? 'border-indigo-300 bg-indigo-50 ring-1 ring-indigo-200'
                              : 'border-slate-200 bg-slate-50'
                            }`}
                        >
                          <span className={`font-semibold flex items-center gap-1.5 ${isInvestigating ? 'text-indigo-900' : 'text-slate-800'}`}>
                            {getInvestigationColumnName(issue)}
                            {isInvestigating && (
                              <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-600 bg-indigo-100 rounded-full px-1.5 py-0.5">
                                Investigating
                              </span>
                            )}
                          </span>
                          <div className="text-right">
                            <div className={`font-mono ${isInvestigating ? 'text-indigo-700' : 'text-slate-600'}`}>
                              {String(issue.old_value ?? '-')} → {String(issue.new_value ?? '-')}
                            </div>
                            {hasDifference && (
                              <div className={`font-mono text-[10px] mt-0.5 ${diffValue > 0 ? 'text-emerald-600' : diffValue < 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                                {diffValue > 0 ? '+' : ''}{formatCurrency(diffValue)}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {multiple && (
                <div className="order-4 rounded-xl border border-indigo-200 bg-white p-4 space-y-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Difference explorer</p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Every flagged difference detected across the selected candidates, listed individually under its own difference name — nothing is merged into a summary.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-2">
                    <select value={selectedDifferenceName} onChange={e => setSelectedDifferenceName(e.target.value)} className="input text-xs">
                      <option value="">All flagged differences ({investigationRows.length})</option>
                      {differenceNameOptions.map(name => (
                        <option key={name} value={name}>{name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="rounded-lg border border-indigo-100 max-h-80 overflow-auto">
                    <table className="w-full text-xs min-w-[700px]">
                      <thead>
                        <tr className="bg-indigo-50 border-b border-indigo-100 text-left">
                          <th className="sticky top-0 z-10 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">Candidate</th>
                          <th className="sticky top-0 z-10 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">Flagged difference</th>
                          <th className="sticky top-0 z-10 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">Value in {file1Header}</th>
                          <th className="sticky top-0 z-10 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">Value in {file2Header}</th>
                          <th className="sticky top-0 z-10 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">Difference</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredInvestigationRows.map(row => (
                          <tr key={`${row.employeeId}-${row.issue.id}`} className="border-b border-slate-100 last:border-0 align-top">
                            <td className="px-3 py-2">
                              <button type="button" onClick={() => onSelectTab(row.employeeId)} className="text-left text-indigo-700 hover:text-indigo-900 font-semibold">
                                {row.bundle.employee_name || row.employeeId}
                              </button>
                              <div className="text-slate-500 font-mono">{row.employeeId}</div>
                            </td>
                            <td className="px-3 py-2 font-semibold text-slate-700">
                              {row.differenceName}
                              <div className="font-normal text-slate-500">{displayValue(row.source.file1_column)} / {displayValue(row.source.file2_column)}</div>
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-700">{displayValue(row.source.file1_value ?? row.issue.old_value)}</td>
                            <td className="px-3 py-2 font-mono text-slate-700">{displayValue(row.source.file2_value ?? row.issue.new_value)}</td>
                            <td className="px-3 py-2 font-mono text-slate-700">{differenceValue(row.issue)}</td>
                          </tr>
                        ))}
                        {filteredInvestigationRows.length === 0 && (
                          <tr><td colSpan="5" className="px-3 py-4 text-center text-slate-500 italic">No flagged differences match this filter.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="order-2">
                <ComponentComparison data={data} focusGroup={focusGroup} hasBreakdown={hasBreakdown} />
              </div>

              {/* Side-by-side rows (all matching rows from each file), tucked away: the comparison above is usually enough */}
              <details className="order-2 group">
                <summary className="text-xs font-medium text-slate-600 cursor-pointer select-none hover:text-slate-900">
                  Every column for this employee in both files
                </summary>
              <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-3">
                  {(data.file1_rows?.length ? data.file1_rows : [null]).map((row, idx) => (
                    <EmployeeRowTable key={idx} label={`${data.file1_label || 'File 1'}${data.file1_rows?.length > 1 ? ` (row ${idx + 1})` : ''}`} row={row} />
                  ))}
                </div>
                <div className="space-y-3">
                  {(data.file2_rows?.length ? data.file2_rows : [null]).map((row, idx) => (
                    <EmployeeRowTable key={idx} label={`${data.file2_label || 'File 2'}${data.file2_rows?.length > 1 ? ` (row ${idx + 1})` : ''}`} row={row} />
                  ))}
                </div>
              </div>
              </details>

              {/* AI investigation */}
              <div className="order-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-indigo-800 uppercase tracking-wide">AI Investigation</p>
                  {investigation && (
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border ${RISK_BADGE_CLASSES[investigation.risk_level] || RISK_BADGE_CLASSES.unknown}`}>
                      {investigation.risk_level || 'unknown'} risk
                    </span>
                  )}
                </div>

                {!investigation ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => onInvestigate(activeId)}
                      disabled={investigating || issues.length === 0}
                      className="btn btn-primary text-xs disabled:opacity-40"
                    >
                      {investigating ? 'Asking the AI…' : 'Ask AI to explain the difference'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onExportDifferences(employeeIds, investigationRows.map(row => row.issue.id).filter(Boolean))}
                      disabled={exportingDifferences || employeeIds.length === 0}
                      className="btn btn-secondary text-xs disabled:opacity-40"
                    >
                      {exportingDifferences ? 'Preparing...' : 'Preview Detailed CSV'}
                    </button>
                  </div>
                ) : (
                  <>
                    {investigation.available === false && investigation.warning && (
                      <p className="text-[11px] text-amber-700 italic">{investigation.warning}</p>
                    )}
                    <p className="text-sm text-slate-800 leading-relaxed">{investigation.explanation}</p>

                    {investigation.root_causes?.length > 0 && (
                      <div className="space-y-1.5">
                        {investigation.root_causes.map((cause, idx) => (
                          <div key={idx} className="rounded-lg border border-white bg-white/70 px-3 py-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-900">{cause.field}</span>
                              <span className="text-[10px] uppercase tracking-wide text-indigo-600 font-semibold">{cause.category}</span>
                            </div>
                            <p className="text-slate-600 mt-0.5">{cause.likely_cause}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    {investigation.recommended_action && (
                      <p className="text-xs text-slate-700"><span className="font-semibold">Recommended action:</span> {investigation.recommended_action}</p>
                    )}

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => onInvestigate(activeId)}
                        disabled={investigating}
                        className="text-[11px] px-2 py-1 rounded border font-semibold bg-white hover:bg-slate-50 border-slate-200 text-slate-600 disabled:opacity-40 transition-colors"
                      >
                        {investigating ? 'Re-running…' : 'Re-run investigation'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onExportDifferences(employeeIds, investigationRows.map(row => row.issue.id).filter(Boolean))}
                        disabled={exportingDifferences || employeeIds.length === 0}
                        className="text-[11px] px-2 py-1 rounded border font-semibold bg-white hover:bg-slate-50 border-slate-200 text-slate-600 disabled:opacity-40 transition-colors"
                      >
                        {exportingDifferences ? 'Preparing...' : 'Preview Detailed CSV'}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function DetailedExportPreviewModal({ preview, onClose, onDownload }) {
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-7xl max-h-[calc(100vh-2rem)] flex flex-col overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Detailed CSV Preview</h2>
            <p className="text-xs text-slate-500 mt-0.5">{preview.rows.length} flagged difference{preview.rows.length === 1 ? '' : 's'} in {preview.filename}</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl leading-none" aria-label="Close preview">✕</button>
        </div>
        <div className="p-5 overflow-auto flex-1">
          <DataTable data={preview.rows} allowHorizontalScroll={true} />
        </div>
        <div className="px-5 py-3 border-t border-slate-200 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn btn-secondary text-xs">Cancel</button>
          <button type="button" onClick={onDownload} className="btn btn-primary text-xs">Download CSV</button>
        </div>
      </div>
    </div>
  );
}

// ─── Review decision dialog ───────────────────────────────────────────────────
const REVIEWER_STORAGE_KEY = 'payroll-reviewer-name';
const ACTION_STATUS = { approve: 'approved', reject: 'rejected', ignore: 'ignored', reopen: 'open' };
// What kind of change an issue is, for bulk approval: its field, or its type when it has no
// field (new hires, resignations). Mirrors the backend rule.
function approvalScope(issue) {
  const field = String(issue?.field || '').trim().replace(/\s+/g, ' ').toLowerCase();
  return field ? `field:${field}` : `type:${issue?.issue_type}`;
}

// A bulk approval covers one field or one employee, so it is a decision someone can explain.
// Returns why it is not allowed, or '' when it is.
function bulkApprovalBlock(issues) {
  const changing = issues.filter(i => i.status !== 'approved');
  if (changing.length <= 1) return '';
  const fields = new Set(changing.map(approvalScope));
  const employees = new Set(changing.map(i => String(i.employee_id ?? '')));
  if (fields.size > 1 && employees.size > 1) {
    return `These ${formatNumber(changing.length)} issues span ${formatNumber(fields.size)} fields and ${formatNumber(employees.size)} employees. To approve in bulk, search for one field or one employee.`;
  }
  return '';
}

// Summary of what a bulk decision covers, shown before it is confirmed.
function summarizeBulk(issues) {
  const byField = new Map();
  let total = 0;
  let largest = null;
  for (const issue of issues) {
    const label = issue.field || formatIssueName(issue.issue_type);
    byField.set(label, (byField.get(label) || 0) + 1);
    const diff = getIssueDifferenceVal(issue);
    if (Number.isFinite(diff)) {
      total += diff;
      if (!largest || Math.abs(diff) > Math.abs(largest.diff)) largest = { issue, diff };
    }
  }
  return {
    employees: new Set(issues.map(i => String(i.employee_id ?? ''))).size,
    fields: [...byField.entries()].sort((a, b) => b[1] - a[1]),
    total,
    largest,
  };
}

const DECISION_COPY = {
  approve: { verb: 'Approve', noteLabel: 'Note (optional)', placeholder: 'e.g. Promotion letter on file', tone: 'bg-emerald-600 hover:bg-emerald-700' },
  reject: { verb: 'Reject', noteLabel: 'Reason (required)', placeholder: 'e.g. Allowance should have stopped in April', tone: 'bg-rose-600 hover:bg-rose-700' },
  ignore: { verb: 'Ignore', noteLabel: 'Reason (optional)', placeholder: 'e.g. Rounding difference', tone: 'bg-slate-700 hover:bg-slate-800' },
  reopen: { verb: 'Reopen', noteLabel: 'Note (optional)', placeholder: 'e.g. Needs a second look', tone: 'bg-blue-600 hover:bg-blue-700' },
};

// Asks who is deciding and why. A rejection needs a reason because it marks a payroll error
// someone has to fix; the name and reason are stored with the issue and in its audit trail.
function DecisionDialog({ request, reviewer, onReviewerChange, onCancel, onConfirm, busy }) {
  const [note, setNote] = useState('');
  const copy = DECISION_COPY[request.action];
  const { issue, count, alreadyInStatus, summary } = request;
  // Rejections always need a reason; so does approving several issues at once, because a bulk
  // approval goes straight into the HR update export.
  const needsReason = request.action === 'reject' || (request.action === 'approve' && !issue && count - alreadyInStatus > 1);
  const canSubmit = !busy && (!needsReason || note.trim().length > 0);
  const noteLabel = needsReason && request.action === 'approve' ? 'Reason (required for a bulk approval)' : copy.noteLabel;

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4" onMouseDown={onCancel}>
      <form
        className="card w-full max-w-md p-5 space-y-4 bg-white shadow-xl"
        onMouseDown={e => e.stopPropagation()}
        onSubmit={e => { e.preventDefault(); if (canSubmit) onConfirm(note.trim()); }}
      >
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            {copy.verb} {issue ? 'this issue' : `${formatNumber(count)} issue${count === 1 ? '' : 's'}`}
          </h2>
          {issue ? (
            <p className="text-xs text-slate-500 mt-1">
              <span className="font-mono">{issue.employee_id || '—'}</span>
              {issue.employee_name ? ` · ${issue.employee_name}` : ''} · {issue.field || formatIssueName(issue.issue_type)}
              {(issue.old_value != null || issue.new_value != null) && (
                <> · <span className="font-mono">{issue.old_value ?? '—'}</span> → <span className="font-mono">{issue.new_value ?? '—'}</span></>
              )}
            </p>
          ) : (
            <p className="text-xs text-slate-500 mt-1">
              Every issue currently shown by your filters
              {alreadyInStatus > 0 ? ` (${formatNumber(alreadyInStatus)} already ${ACTION_STATUS[request.action]} will stay as they are)` : ''}.
              Each one is logged with your name{needsReason ? ' and this reason' : ''}.
            </p>
          )}
          {!issue && summary && (
            <div className="mt-3 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700 space-y-1">
              <p>
                <span className="font-semibold">{formatNumber(count - alreadyInStatus)}</span> to change
                {' · '}{formatNumber(summary.employees)} employee{summary.employees === 1 ? '' : 's'}
                {summary.total !== 0 && <> · net effect <span className="font-mono">{summary.total > 0 ? '+' : ''}{formatCurrency(summary.total)}</span></>}
              </p>
              <p className="text-slate-500">
                {summary.fields.slice(0, 4).map(([label, n]) => `${label} (${formatNumber(n)})`).join(', ')}
                {summary.fields.length > 4 ? `, and ${formatNumber(summary.fields.length - 4)} more` : ''}
              </p>
              {summary.largest && (
                <p className="text-slate-500">
                  Largest: <span className="font-mono">{summary.largest.issue.employee_id || '—'}</span>
                  {summary.largest.issue.employee_name ? ` ${summary.largest.issue.employee_name}` : ''}, {summary.largest.issue.field || formatIssueName(summary.largest.issue.issue_type)}{' '}
                  <span className="font-mono">{summary.largest.diff > 0 ? '+' : ''}{formatCurrency(summary.largest.diff)}</span>
                </p>
              )}
            </div>
          )}
        </div>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">Your name</span>
          <input
            type="text"
            value={reviewer}
            onChange={e => onReviewerChange(e.target.value)}
            placeholder="Payroll Officer"
            maxLength={80}
            autoFocus={!reviewer}
            className="input text-sm w-full"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">{noteLabel}</span>
          <textarea
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder={copy.placeholder}
            rows={3}
            maxLength={1000}
            autoFocus={!!reviewer}
            onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canSubmit) onConfirm(note.trim()); }}
            className="input text-sm w-full resize-none"
          />
        </label>

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="btn btn-secondary text-xs">Cancel</button>
          <button type="submit" disabled={!canSubmit} className={`btn text-xs text-white disabled:opacity-40 ${copy.tone}`}>
            {busy ? 'Saving…' : copy.verb}
          </button>
        </div>
      </form>
    </div>
  );
}

// ─── Mode tab bar ─────────────────────────────────────────────────────────────
function ModeTabBar({ mode, onChange }) {
  const tabs = [
    { value: 'audit', label: 'Payroll Audit' },
    { value: 'column', label: 'Column Comparison' },
  ];
  return (
    <div className="flex rounded-lg border border-slate-200 overflow-hidden w-fit bg-slate-50 p-0.5 gap-0.5">
      {tabs.map(tab => (
        <button
          key={tab.value}
          type="button"
          onClick={() => onChange(tab.value)}
          className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition-all ${mode === tab.value
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-500 hover:text-slate-700 hover:bg-white/60'
            }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export default function Comparison() {
  const [files, setFiles] = useState([]);
  const [file1, setFile1] = useState('');
  const [file2, setFile2] = useState('');
  const [file1Label, setFile1Label] = useState('');
  const [file2Label, setFile2Label] = useState('');
  const [file1Columns, setFile1Columns] = useState([]);
  const [file2Columns, setFile2Columns] = useState([]);
  const [file1ColumnsFileId, setFile1ColumnsFileId] = useState('');
  const [file2ColumnsFileId, setFile2ColumnsFileId] = useState('');
  const [loading, setLoading] = useState(false);
  const [droppingBasicSalaryFile, setDroppingBasicSalaryFile] = useState('');
  const [basicSalaryDropStatus, setBasicSalaryDropStatus] = useState({});
  const [result, setResult] = useState(null);
  const [errorDetails, setErrorDetails] = useState(null);
  const [reconciliationRun, setReconciliationRun] = useState(null);
  const [reconciliationActionId, setReconciliationActionId] = useState('');
  const [reconciliationExport, setReconciliationExport] = useState(null);
  const [exportingReconciliation, setExportingReconciliation] = useState(false);
  const [exportingRoleDifferences, setExportingRoleDifferences] = useState(false);
  const [exportingInvestigatedDifferences, setExportingInvestigatedDifferences] = useState(false);
  const [detailedExportPreview, setDetailedExportPreview] = useState(null);
  const [selectedEmployeeIds, setSelectedEmployeeIds] = useState(() => new Set());
  const [investigateEmployeeIds, setInvestigateEmployeeIds] = useState([]);
  const [investigateIssueFields, setInvestigateIssueFields] = useState([]);
  const [investigateActiveId, setInvestigateActiveId] = useState(null);
  const [investigateBundles, setInvestigateBundles] = useState({});
  const [investigateLoadingIds, setInvestigateLoadingIds] = useState(() => new Set());
  const [investigatingIds, setInvestigatingIds] = useState(() => new Set());
  // Tracks in-flight investigation requests (bundle fetch + AI call) keyed so closing the
  // modal can abort every pending request instead of letting them keep running unseen.
  const investigateControllersRef = useRef(new Map());

  const [mode, setMode] = useState('audit');   // 'audit' | 'column'
  const [auditType, setAuditType] = useState('full');    // 'full' | 'allowances' | 'deductions'
  const [showColumnClassification, setShowColumnClassification] = useState(false);
  // Layout: setup folds into a one-line summary after a run; results are split into tabs.
  const [setupCollapsed, setSetupCollapsed] = useState(false);
  const [showFileOptions, setShowFileOptions] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [resultsTab, setResultsTab] = useState('review');
  const [reconFilter, setReconFilter] = useState('open'); // 'all' | 'open' | 'approved' | 'rejected' | 'ignored'
  const [reconSearch, setReconSearch] = useState('');
  const [reconTypeFilter, setReconTypeFilter] = useState('all');
  const [reconDifferenceOperator, setReconDifferenceOperator] = useState('any');
  const [reconDifferenceValue, setReconDifferenceValue] = useState('');
  const [reconPage, setReconPage] = useState(1);
  const [reconPageSize, setReconPageSize] = useState(50);
  const [loadingBulk, setLoadingBulk] = useState(false);
  const [runningNameAudit, setRunningNameAudit] = useState(false);
  // Optional breakdown of File 1's allowances and deductions (one row per employee), used by
  // the investigation to trace where a total differs.
  const [breakdownFile, setBreakdownFile] = useState('');
  const [breakdownColumns, setBreakdownColumns] = useState([]);
  const [breakdownIdCol, setBreakdownIdCol] = useState('');
  const [decisionRequest, setDecisionRequest] = useState(null); // { action, issueIds, issue?, count, alreadyInStatus }
  const [reviewerName, setReviewerName] = useState(() => {
    try { return window.localStorage.getItem(REVIEWER_STORAGE_KEY) || ''; } catch { return ''; }
  });

  useEffect(() => {
    try { window.localStorage.setItem(REVIEWER_STORAGE_KEY, reviewerName); } catch { /* storage unavailable */ }
  }, [reviewerName]);

  // Column definitions state
  const [mergedCatalog, setMergedCatalog] = useState(PAYROLL_FIELD_CATALOG);
  const [apiColDefs, setApiColDefs] = useState([]);
  const [showColDefsManager, setShowColDefsManager] = useState(false);
  const [undetectedCols, setUndetectedCols] = useState([]);
  const [savingColDef, setSavingColDef] = useState(false);

  const [matchOptions, setMatchOptions] = useState({
    idCol1: '',
    idCol2: '',
    nameCol1: '',
    nameCol2: '',
    normalizeIds: true,
    keepDigits: 0,
    tolerance: DEFAULT_TOLERANCE,
  });

  const [auditMappings, setAuditMappings] = useState([]);
  const [columnMappings, setColumnMappings] = useState([createEmptyMapping()]);

  const mappingFilePair = useRef('');

  function clearErrorDetails() { setErrorDetails(null); }

  function buildRequestContext() {
    return {
      mode,
      audit_type: mode === 'audit' ? auditType : undefined,
      file1_id: file1,
      file2_id: file2,
      id_col1: matchOptions.idCol1,
      id_col2: matchOptions.idCol2,
      mapped_fields_count: activeMappings.length,
      mapped_fields: activeMappings.map(m => m.label || `${m.file1} / ${m.file2}`),
    };
  }

  function captureError(error) {
    const detail = error?.response?.data?.detail;
    let message = 'Unexpected error while processing request';
    const httpCode = error?.response?.status || null;

    if (typeof detail === 'string' && detail.trim()) message = detail;
    else if (Array.isArray(detail)) message = detail.map(i => i?.msg || JSON.stringify(i)).join('; ');
    else if (detail && typeof detail === 'object') message = detail.message || JSON.stringify(detail);
    else if (error?.message) message = error.message;

    setErrorDetails({
      title: mode === 'audit' ? 'Failed payroll audit request' : 'Failed comparison request',
      message,
      backend_code: httpCode,
      timestamp: new Date().toISOString(),
      request_context: buildRequestContext(),
    });
  }

  const activeMappings = useMemo(
    () => (mode === 'audit' ? auditMappings : columnMappings).filter(m => m.file1 && m.file2),
    [mode, auditMappings, columnMappings]
  );

  useEffect(() => {
    loadFiles();
    loadColumnDefinitions();
    loadSavedAudit();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setFile1Columns([]);
    setFile1ColumnsFileId('');
    setMatchOptions(prev => ({ ...prev, idCol1: '', nameCol1: '' }));
    if (file1) {
      loadFileColumns(file1).then(columns => {
        if (cancelled) return;
        setFile1Columns(columns);
        setFile1ColumnsFileId(file1);
      });
    }
    return () => { cancelled = true; };
  }, [file1]);

  useEffect(() => {
    let cancelled = false;
    setFile2Columns([]);
    setFile2ColumnsFileId('');
    setMatchOptions(prev => ({ ...prev, idCol2: '', nameCol2: '' }));
    if (file2) {
      loadFileColumns(file2).then(columns => {
        if (cancelled) return;
        setFile2Columns(columns);
        setFile2ColumnsFileId(file2);
      });
    }
    return () => { cancelled = true; };
  }, [file2]);

  useEffect(() => {
    if (file1) {
      const name = files.find(f => f.id === file1)?.filename || '';
      setFile1Label(name);
    } else {
      setFile1Label('');
    }
  }, [file1, files]);

  useEffect(() => {
    if (file2) {
      const name = files.find(f => f.id === file2)?.filename || '';
      setFile2Label(name);
    } else {
      setFile2Label('');
    }
  }, [file2, files]);

  useEffect(() => {
    let cancelled = false;
    setBreakdownColumns([]);
    setBreakdownIdCol('');
    if (breakdownFile) {
      loadFileColumns(breakdownFile).then(columns => {
        if (cancelled) return;
        setBreakdownColumns(columns);
        setBreakdownIdCol(inferIdColumn(columns) || '');
      });
    }
    return () => { cancelled = true; };
  }, [breakdownFile]); // eslint-disable-line react-hooks/exhaustive-deps

  const breakdownParams = breakdownFile
    ? { breakdown_file_id: breakdownFile, ...(breakdownIdCol ? { breakdown_id_col: breakdownIdCol } : {}) }
    : undefined;

  useEffect(() => {
    if (file1Columns.length === 0) return;
    setMatchOptions(prev => ({
      ...prev,
      idCol1: prev.idCol1 || inferIdColumn(file1Columns),
      nameCol1: prev.nameCol1 || inferNameColumn(file1Columns),
    }));
  }, [file1Columns]);

  useEffect(() => {
    if (file2Columns.length === 0) return;
    setMatchOptions(prev => ({
      ...prev,
      idCol2: prev.idCol2 || inferIdColumn(file2Columns),
      nameCol2: prev.nameCol2 || inferNameColumn(file2Columns),
    }));
  }, [file2Columns]);

  useEffect(() => {
    if (file1ColumnsFileId !== file1 || file2ColumnsFileId !== file2) return;
    if (file1Columns.length === 0 || file2Columns.length === 0) return;
    if (mode === 'audit') {
      const pairKey = `${file1}|${file2}|${auditType}`;
      if (mappingFilePair.current === pairKey) return;
      mappingFilePair.current = pairKey;
      const mappings = inferPayrollMappingsForType(file1Columns, file2Columns, auditType, mergedCatalog);
      setAuditMappings(mappings);
      setUndetectedCols(computeUndetectedColumns(file1Columns, file2Columns, mappings, ...identityColumns()));
    } else {
      const pairKey = `${file1}|${file2}`;
      if (mappingFilePair.current === pairKey) return;
      mappingFilePair.current = pairKey;
      setColumnMappings([createEmptyMapping()]);
    }
  }, [file1, file2, file1Columns, file2Columns, file1ColumnsFileId, file2ColumnsFileId, auditType, mode, mergedCatalog]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (mode !== 'audit' || file1Columns.length === 0 || file2Columns.length === 0) return;
    const mappings = inferPayrollMappingsForType(file1Columns, file2Columns, auditType, mergedCatalog);
    setAuditMappings(mappings);
    setUndetectedCols(computeUndetectedColumns(file1Columns, file2Columns, mappings, ...identityColumns()));
  }, [auditType]); // eslint-disable-line react-hooks/exhaustive-deps

  // The ID and name columns are never payroll fields to audit, so keep them out of the
  // "not matched automatically" list when the user picks different ones.
  useEffect(() => {
    const [id1, id2, name1, name2] = identityColumns();
    const exclude1 = new Set([id1, name1].filter(Boolean));
    const exclude2 = new Set([id2, name2].filter(Boolean));
    setUndetectedCols(prev => {
      const next = prev.filter(r => !exclude1.has(r.col1) && !exclude2.has(r.col2));
      return next.length === prev.length ? prev : next;
    });
  }, [matchOptions.idCol1, matchOptions.idCol2, matchOptions.nameCol1, matchOptions.nameCol2]); // eslint-disable-line react-hooks/exhaustive-deps

  // ID/name columns to leave out of the undetected list. Falls back to the inferred columns
  // because the mapping effect runs in the same pass that resets the selections for a new file.
  function identityColumns() {
    return [
      matchOptions.idCol1 || inferIdColumn(file1Columns),
      matchOptions.idCol2 || inferIdColumn(file2Columns),
      matchOptions.nameCol1 || inferNameColumn(file1Columns),
      matchOptions.nameCol2 || inferNameColumn(file2Columns),
    ];
  }

  function addColumnMapping() {
    setColumnMappings(prev => [...prev, createEmptyMapping()]);
  }

  function removeColumnMapping(index) {
    setColumnMappings(prev => prev.filter((_, i) => i !== index));
  }

  function updateColumnMapping(index, field, value) {
    setColumnMappings(prev => prev.map((mapping, i) => {
      if (i !== index) return mapping;
      const next = { ...mapping, [field]: value };
      if ((field === 'file1' || field === 'file2') && !next.label) {
        const col1 = field === 'file1' ? value : next.file1;
        const col2 = field === 'file2' ? value : next.file2;
        if (col1 && col2) next.label = col1 === col2 ? col1 : `${col1} / ${col2}`;
      }
      if (field === 'file1' || field === 'file2' || field === 'label') {
        next.type = inferFieldType(next.file1, next.file2, next.label);
      }
      return next;
    }));
  }

  async function loadFiles() {
    try {
      const data = await listFiles();
      setFiles(data.files || []);
    } catch {
      toast.error('Failed to load files');
    }
  }

  async function loadSavedAudit() {
    try {
      const saved = window.localStorage.getItem(AUDIT_RESULT_STORAGE_KEY);
      if (saved) setResult(JSON.parse(saved));
    } catch {
      window.localStorage.removeItem(AUDIT_RESULT_STORAGE_KEY);
    }

    try {
      const data = await listReconciliationRuns();
      const latestRun = data.runs?.[0];
      if (latestRun?.id) await refreshReconciliationRun(latestRun.id);
    } catch {
      // The saved audit can still render when reconciliation history is unavailable.
    }
  }

  async function loadColumnDefinitions() {
    try {
      const data = await getColumnDefinitions();
      const entries = data.entries || [];
      setApiColDefs(entries);
      const catalog = buildMergedCatalog(entries);
      setMergedCatalog(catalog);
      // Reset pair key so mappings regenerate with the enriched catalog
      mappingFilePair.current = '';
    } catch {
      // Non-fatal: fall back to base catalog silently
    }
  }

  async function loadFileColumns(fileId) {
    try {
      const data = await getFileColumns(fileId);
      return data.columns || [];
    } catch {
      toast.error('Failed to load columns');
      return [];
    }
  }

  async function handleComparisonSheetChange(fileId, sheetName) {
    try {
      await selectFileSheet(fileId, sheetName);
      const columns = await loadFileColumns(fileId);
      if (file1 === fileId) {
        setFile1Columns(columns);
        setFile1ColumnsFileId(fileId);
        setMatchOptions(prev => ({ ...prev, idCol1: '', nameCol1: '' }));
      }
      if (file2 === fileId) {
        setFile2Columns(columns);
        setFile2ColumnsFileId(fileId);
        setMatchOptions(prev => ({ ...prev, idCol2: '', nameCol2: '' }));
      }
      mappingFilePair.current = '';
      await loadFiles();
      toast.success(`Using sheet "${sheetName}"`);
    } catch (error) {
      toast.error(error.response?.data?.detail || 'Failed to select sheet');
    }
  }

  function handleUndetectedColChange(index, field, value) {
    setUndetectedCols(prev => prev.map((r, i) => i === index ? { ...r, [field]: value } : r));
  }

  function handleAddUndetectedToAudit() {
    const selected = undetectedCols.filter(r => r.include && (r.col1 || r.col2));
    if (selected.length === 0) {
      toast.error('Select rows with columns filled in to add them');
      return;
    }
    const newMappings = selected.map(r => ({
      file1: r.col1,
      file2: r.col2,
      label: r.label || r.col1 || r.col2,
      type: 'currency',
      category: r.category || 'allowances',
      threshold: '',
    }));
    if (mode === 'audit') {
      setAuditMappings(prev => [...prev, ...newMappings]);
    } else {
      setColumnMappings(prev => [...prev, ...newMappings]);
    }
    // Remove the added rows from undetected list
    const addedCol1s = new Set(selected.map(r => r.col1).filter(Boolean));
    const addedCol2s = new Set(selected.map(r => r.col2).filter(Boolean));
    setUndetectedCols(prev => prev.filter(r => !addedCol1s.has(r.col1) && !addedCol2s.has(r.col2)));
    toast.success(`Added ${newMappings.length} column pair(s)`);
  }

  async function handleSaveUndetectedToConfig() {
    const selected = undetectedCols.filter(r => r.include);
    if (selected.length === 0) { toast.error('Select at least one row to save'); return; }
    setSavingColDef(true);
    try {
      for (const row of selected) {
        if (!row.label.trim()) continue;
        const aliases = [row.col1, row.col2, row.label]
          .filter(Boolean)
          .map(s => s.toLowerCase().trim())
          .filter((v, i, a) => a.indexOf(v) === i);
        await addColumnDefinitionEntry({ label: row.label, aliases, category: row.category, type: 'currency' });
      }
      toast.success(`Saved ${selected.length} column definition(s). Future uploads will auto-detect these columns.`);
      // Reload catalog so new entries are used from now on
      await loadColumnDefinitions();
    } catch {
      toast.error('Failed to save some column definitions');
    } finally {
      setSavingColDef(false);
    }
  }

  async function handleRun(matchUnmatchedByName = false) {
    matchUnmatchedByName = matchUnmatchedByName === true;
    if (file1ColumnsFileId !== file1 || file2ColumnsFileId !== file2) {
      toast.error('Wait for the selected files to finish loading');
      return;
    }
    if (!file1 || !file2 || !matchOptions.idCol1 || !matchOptions.idCol2) {
      toast.error('Select both files and employee ID columns');
      return;
    }
    if (activeMappings.length === 0) {
      toast.error(mode === 'audit' ? 'No matching payroll fields found — try different files' : 'Add at least one column pair');
      return;
    }

    // Build column_roles map from manual overrides (excludes 'auto')
    const column_roles = {};
    activeMappings.forEach(m => {
      if (m.category && m.category !== 'auto' && m.label) {
        column_roles[m.label] = m.category;
      }
    });

    const isColumnMode = mode === 'column';
    const isFullPayrollAudit = mode === 'audit' && auditType === 'full';
    const hasExplicitNameMapping = activeMappings.some(
      m => (m.label || '').trim().toLowerCase() === 'name' || m.type === 'name'
    );
    const includeNameMapping = isFullPayrollAudit || hasExplicitNameMapping;

    setLoading(true);
    clearErrorDetails();
    try {
      const data = await compareEmployeeData({
        file1_id: file1,
        file2_id: file2,
        id_col1: matchOptions.idCol1,
        id_col2: matchOptions.idCol2,
        column_mappings: activeMappings,
        name_col1: matchOptions.nameCol1 || null,
        name_col2: matchOptions.nameCol2 || null,
        normalize_ids: matchOptions.normalizeIds,
        keep_digits: 0,
        tolerance: Number(matchOptions.tolerance) || DEFAULT_TOLERANCE,
        use_ai: false,
        column_roles: Object.keys(column_roles).length > 0 ? column_roles : null,
        file1_label: file1Label || null,
        file2_label: file2Label || null,
        match_unmatched_by_name: matchUnmatchedByName,
        include_name_mapping: includeNameMapping,
        include_presence_issues: isFullPayrollAudit,
      });
      const completedResult = { type: 'employee-data', ...data };
      setResult(completedResult);
      setSetupCollapsed(true);
      window.localStorage.setItem(AUDIT_RESULT_STORAGE_KEY, JSON.stringify(completedResult));
      setReconciliationExport(null);
      if (data.reconciliation_run?.id) {
        const run = await refreshReconciliationRun(data.reconciliation_run.id);
        const carried = run?.summary?.carried_forward_decisions || 0;
        if (carried > 0) {
          toast.success(`Kept ${formatNumber(carried)} review decision${carried === 1 ? '' : 's'} from earlier runs on these files`, { duration: 6000 });
        }
      } else {
        setReconciliationRun(null);
      }
      if (data.reconciliation_warning) {
        toast.error(`Completed, but review setup failed: ${data.reconciliation_warning}`);
      }
      clearErrorDetails();
      toast.success(
        matchUnmatchedByName
          ? nameAuditSummary(data.summary)
          : (mode === 'audit' ? 'Payroll audit completed' : 'Comparison completed')
      );
    } catch (error) {
      captureError(error);
      toast.error(error.response?.data?.detail || 'Request failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleRunNameBasedAudit() {
    const unmatchedCount = unmatchedEmployeeIds.length;
    if (unmatchedCount === 0) return;
    if (!window.confirm(`Compare the mapped payroll fields for ${unmatchedCount} employee(s) currently unmatched by ID, pairing unique names from the selected name columns? This creates a separate reconciliation run and leaves the ID-based run unchanged.`)) return;

    setRunningNameAudit(true);
    try {
      await handleRun(true);
    } finally {
      setRunningNameAudit(false);
    }
  }

  async function handleDropBlankBasicSalary(fileNumber) {
    const fileId = fileNumber === 1 ? file1 : file2;
    const fileLabel = fileNumber === 1 ? selectedFileNames.fileA : selectedFileNames.fileB;
    if (!fileId || !window.confirm(`Drop all blank or zero basic salary rows from ${fileLabel}?`)) return;

    setDroppingBasicSalaryFile(fileId);
    setBasicSalaryDropStatus(prev => ({ ...prev, [fileId]: { state: 'dropping', fileLabel } }));
    try {
      const response = await dropBlankBasicSalaryRows(fileId);
      setBasicSalaryDropStatus(prev => ({
        ...prev,
        [fileId]: { state: 'completed', fileLabel, removedCount: response.removed_count },
      }));
      toast.success(`Dropped ${response.removed_count} row${response.removed_count === 1 ? '' : 's'} from ${fileLabel}`);
      await handleRun();
    } catch (error) {
      setBasicSalaryDropStatus(prev => ({
        ...prev,
        [fileId]: { state: 'failed', fileLabel, message: error.response?.data?.detail || 'Operation failed' },
      }));
      toast.error(error.response?.data?.detail || 'Failed to drop blank basic salary rows');
    } finally {
      setDroppingBasicSalaryFile('');
    }
  }

  function handleCategoryOverride(mappingIndex, category) {
    setAuditMappings(prev => prev.map((m, i) =>
      i === mappingIndex ? { ...m, category } : m
    ));
  }

  function handleThresholdOverride(mappingIndex, threshold) {
    setAuditMappings(prev => prev.map((m, i) =>
      i === mappingIndex ? { ...m, threshold } : m
    ));
  }

  function handleFile1ColumnOverride(mappingIndex, col1) {
    setAuditMappings(prev => prev.map((m, i) => {
      if (i !== mappingIndex) return m;
      const next = { ...m, file1: col1 };
      if (!next.label && col1) next.label = col1;
      next.type = inferFieldType(col1, next.file2, next.label);
      return next;
    }));
  }

  function handleFile2ColumnOverride(mappingIndex, col2) {
    setAuditMappings(prev => prev.map((m, i) => {
      if (i !== mappingIndex) return m;
      const next = { ...m, file2: col2 };
      if (!next.label && col2) next.label = col2;
      next.type = inferFieldType(next.file1, col2, next.label);
      return next;
    }));
  }

  function handleFieldLabelOverride(mappingIndex, label) {
    setAuditMappings(prev => prev.map((m, i) =>
      i === mappingIndex ? { ...m, label } : m
    ));
  }

  function handleRemoveAuditMapping(mappingIndex) {
    setAuditMappings(prev => prev.filter((_, i) => i !== mappingIndex));
  }

  function handleAddAuditMapping() {
    setAuditMappings(prev => [
      ...prev,
      { file1: '', file2: '', label: '', type: 'currency', category: 'allowances' }
    ]);
  }

  function handleResetAuditMappings() {
    if (!file1Columns.length || !file2Columns.length) return;
    const mappings = inferPayrollMappingsForType(file1Columns, file2Columns, auditType, mergedCatalog);
    setAuditMappings(mappings);
    setUndetectedCols(computeUndetectedColumns(
      file1Columns, file2Columns, mappings,
      matchOptions.idCol1, matchOptions.idCol2,
      matchOptions.nameCol1, matchOptions.nameCol2,
    ));
    toast.success('Mappings reset to auto-detected defaults');
  }

  function handleDownloadResult(fileId) {
    window.open(downloadCsv(fileId), '_blank');
  }

  async function refreshReconciliationRun(runId) {
    try {
      const run = await getReconciliationRun(runId);
      setReconciliationRun(run);
      return run;
    } catch {
      toast.error('Failed to load reconciliation review');
      return null;
    }
  }

  // Approve and reopen apply at once (once we know who is reviewing); reject and ignore ask
  // for a reason first.
  function handleReconciliationAction(issueId, action) {
    if (!reconciliationRun?.id) return;
    const needsDialog = action === 'reject' || action === 'ignore' || !reviewerName.trim();
    if (!needsDialog) {
      applyIssueDecision(issueId, action, '');
      return;
    }
    const issue = (reconciliationRun.issues || []).find(i => i.id === issueId);
    setDecisionRequest({ action, issueIds: [issueId], issue, count: 1, alreadyInStatus: 0 });
  }

  async function applyIssueDecision(issueId, action, note) {
    const runId = reconciliationRun?.id;
    if (!runId) return false;
    setReconciliationActionId(issueId);
    try {
      const run = await applyReconciliationAction(runId, issueId, action, note, reviewerName.trim());
      setReconciliationRun(run);
      setReconciliationExport(null);
      return true;
    } catch (error) {
      toast.error(error.response?.data?.detail || 'Failed to update issue');
      return false;
    } finally {
      setReconciliationActionId('');
    }
  }

  async function confirmDecision(note) {
    const request = decisionRequest;
    if (!request) return;
    const ok = request.issue
      ? await applyIssueDecision(request.issueIds[0], request.action, note)
      : await applyBulkDecision(request, note);
    if (ok) setDecisionRequest(null);
  }

  function toggleEmployeeSelection(employeeId) {
    if (!employeeId) return;
    setSelectedEmployeeIds(prev => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  }

  function isRequestCancelled(error) {
    return error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError';
  }

  // Opens the investigation modal for one or more employees. Each employee's bundle is
  // fetched and stored independently, keyed by employee_id, so their data never mixes.
  async function handleOpenInvestigation(employeeIds) {
    const runId = reconciliationRun?.id;
    const ids = Array.from(new Set((Array.isArray(employeeIds) ? employeeIds : [employeeIds]).filter(Boolean)));
    if (!runId || ids.length === 0) return;

    setInvestigateEmployeeIds(ids);
    setInvestigateIssueFields(Array.from(new Set(
      filteredIssues
        .filter(issue => ids.includes(issue.employee_id))
        .map(issue => issue.field)
        .filter(Boolean)
    )));
    setInvestigateActiveId(ids[0]);
    setInvestigateLoadingIds(new Set(ids));

    const entries = await Promise.all(ids.map(async (employeeId) => {
      const controller = new AbortController();
      investigateControllersRef.current.set(`bundle:${employeeId}`, controller);
      try {
        const bundle = await getEmployeeBundle(runId, employeeId, { signal: controller.signal, params: breakdownParams });
        return [employeeId, bundle];
      } catch (error) {
        if (isRequestCancelled(error)) return [employeeId, null];
        toast.error(error.response?.data?.detail || `Failed to load data for ${employeeId}`);
        return [employeeId, { employee_id: employeeId, error: true }];
      } finally {
        investigateControllersRef.current.delete(`bundle:${employeeId}`);
      }
    }));

    setInvestigateBundles(prev => {
      const next = { ...prev };
      for (const [id, bundle] of entries) {
        if (bundle) next[id] = bundle;
      }
      return next;
    });
    setInvestigateLoadingIds(new Set());
  }

  function handleCloseInvestigation() {
    // Abort every in-flight bundle/AI request so nothing keeps running after the modal closes.
    for (const controller of investigateControllersRef.current.values()) {
      controller.abort();
    }
    investigateControllersRef.current.clear();

    setInvestigateEmployeeIds([]);
    setInvestigateIssueFields([]);
    setInvestigateActiveId(null);
    setInvestigateBundles({});
    setInvestigateLoadingIds(new Set());
    setInvestigatingIds(new Set());
  }

  // Runs the AI investigation for a single employee and updates only that employee's
  // entry in the bundle map, keeping every employee's result isolated.
  async function handleRunInvestigation(employeeId) {
    const runId = reconciliationRun?.id;
    if (!runId || !employeeId) return;
    const controller = new AbortController();
    investigateControllersRef.current.set(`investigate:${employeeId}`, controller);
    setInvestigatingIds(prev => new Set(prev).add(employeeId));
    try {
      const bundle = await investigateEmployee(runId, employeeId, { signal: controller.signal, params: breakdownParams });
      setInvestigateBundles(prev => ({ ...prev, [employeeId]: bundle }));
    } catch (error) {
      if (!isRequestCancelled(error)) {
        toast.error(error.response?.data?.detail || `AI investigation failed for ${employeeId}`);
      }
    } finally {
      investigateControllersRef.current.delete(`investigate:${employeeId}`);
      setInvestigatingIds(prev => {
        const next = new Set(prev);
        next.delete(employeeId);
        return next;
      });
    }
  }

  // Fires one independent AI call per employee (in parallel); each result lands only
  // in that employee's own bundle entry so results never bleed across employees.
  async function handleRunInvestigationAll(employeeIds) {
    await Promise.all((employeeIds || []).map(id => handleRunInvestigation(id)));
  }


  async function handleExportApprovedUpdates() {
    const runId = reconciliationRun?.id;
    if (!runId) return;
    setExportingReconciliation(true);
    try {
      const data = await exportApprovedReconciliationUpdates(runId);
      setReconciliationExport(data);
      toast.success(`Generated ${Object.keys(data.files || {}).length} update file(s)`);
    } catch (error) {
      toast.error(error.response?.data?.detail || 'Failed to export approved updates');
    } finally {
      setExportingReconciliation(false);
    }
  }

  async function handleExportRoleDifferences() {
    const runId = reconciliationRun?.id;
    if (!runId) return;
    setExportingRoleDifferences(true);
    try {
      const data = await exportRoleDifferences(runId);
      setReconciliationExport(data);
      const file = data.files?.role_differences;
      if (file?.file_id) {
        window.open(downloadCsv(file.file_id, 'role_differences.csv'), '_blank');
      }
      toast.success(`Generated ${data.role_differences || 0} role difference record(s)`);
    } catch (error) {
      toast.error(error.response?.data?.detail || 'Failed to export role differences');
    } finally {
      setExportingRoleDifferences(false);
    }
  }

  async function handleExportInvestigatedDifferences(employeeIds, issueIds = []) {
    const runId = reconciliationRun?.id;
    const ids = Array.from(new Set((Array.isArray(employeeIds) ? employeeIds : [employeeIds]).filter(Boolean)));
    if (!runId || ids.length === 0) return;

    setExportingInvestigatedDifferences(true);
    try {
      const uniqueIssueIds = Array.from(new Set(issueIds.filter(Boolean)));
      const response = await exportInvestigatedDifferences(runId, ids, uniqueIssueIds);
      const disposition = response.headers?.['content-disposition'] || '';
      const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || 'payroll_difference_details.csv';
      const reportBlob = response.data instanceof Blob
        ? response.data
        : new Blob([response.data], { type: 'text/csv;charset=utf-8' });
      if (reportBlob.size === 0) throw new Error('The server returned an empty detailed report');
      const parsed = Papa.parse(await reportBlob.text(), {
        header: true,
        skipEmptyLines: true,
      });
      if (parsed.errors.length > 0) throw new Error(parsed.errors[0].message || 'Could not preview the detailed report');
      if (uniqueIssueIds.length > 0 && parsed.data.length !== uniqueIssueIds.length) {
        throw new Error(`Expected ${uniqueIssueIds.length} flagged differences but received ${parsed.data.length}`);
      }
      setDetailedExportPreview({
        blob: reportBlob,
        filename,
        rows: parsed.data,
      });
    } catch (error) {
      let message = error.message || 'Failed to export investigated differences';
      const responseData = error.response?.data;
      if (responseData instanceof Blob) {
        try {
          const payload = JSON.parse(await responseData.text());
          message = payload.detail || message;
        } catch {
          // Keep the original browser or network error.
        }
      } else if (responseData?.detail) {
        message = responseData.detail;
      }
      toast.error(message);
    } finally {
      setExportingInvestigatedDifferences(false);
    }
  }

  function handleDownloadDetailedExport() {
    if (!detailedExportPreview) return;
    const url = URL.createObjectURL(detailedExportPreview.blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = detailedExportPreview.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast.success(`Downloaded ${detailedExportPreview.rows.length} flagged difference(s)`);
    setDetailedExportPreview(null);
  }

  const selectedFileNames = useMemo(() => ({
    fileA: file1Label || files.find(f => f.id === file1)?.filename || 'File 1',
    fileB: file2Label || files.find(f => f.id === file2)?.filename || 'File 2',
  }), [files, file1, file2, file1Label, file2Label]);

  function auditFileDisplayName(name) {
    if (name === 'only_in_file1') {
      return `Only in ${result?.file_labels?.file1 || selectedFileNames.fileA}`;
    }
    if (name === 'only_in_file2') {
      return `Only in ${result?.file_labels?.file2 || selectedFileNames.fileB}`;
    }
    // field_differences → "Field differences"; missing_ids_file1 → "Missing ids (EBITS.xlsx)"
    const fileMatch = String(name).match(/_?file([12])$/);
    const fileSuffix = fileMatch
      ? ` (${fileMatch[1] === '1' ? (result?.file_labels?.file1 || selectedFileNames.fileA) : (result?.file_labels?.file2 || selectedFileNames.fileB)})`
      : '';
    const words = String(name).replace(/_?file[12]$/, '').replace(/_/g, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1) + fileSuffix;
  }

  const previewColumns = useMemo(() => {
    const fileAName = selectedFileNames.fileA || 'File 1';
    const fileBName = selectedFileNames.fileB || 'File 2';

    return [
      {
        accessorKey: 'employee_id',
        header: 'Employee ID',
        cell: ({ row }) => {
          const empId = row.original.employee_id || row.original.file1_id || row.original.file2_id;
          const name = row.original.file1_name || row.original.file2_name;
          return (
            <div className="py-1">
              <div className="font-semibold text-slate-900 text-xs">{empId}</div>
              {name && <div className="text-[10px] text-slate-500 font-medium truncate max-w-[150px]">{name}</div>}
            </div>
          );
        }
      },
      {
        accessorKey: 'field',
        header: 'Field / Column',
        cell: ({ row }) => {
          const field = row.original.field || '—';
          const col1 = row.original.file1_column;
          const col2 = row.original.file2_column;
          return (
            <div className="py-1">
              <div className="font-medium text-slate-800 text-xs">{field}</div>
              {(col1 || col2) && (
                <div className="text-[10px] text-slate-400 font-mono mt-0.5 flex flex-wrap items-center gap-1">
                  {col1 && <span className="bg-slate-100 px-1 py-0.5 rounded border border-slate-200/60">{col1}</span>}
                  {col1 && col2 && col1 !== col2 && <span className="text-slate-300">→</span>}
                  {col2 && col1 !== col2 && <span className="bg-slate-100 px-1 py-0.5 rounded border border-slate-200/60">{col2}</span>}
                </div>
              )}
            </div>
          );
        }
      },
      {
        accessorKey: 'file1_value',
        header: `Value in ${fileAName}`,
        cell: ({ row }) => {
          const val = row.original.file1_value;
          const isNum = row.original.comparison_type === 'currency' || row.original.comparison_type === 'number';
          if (val === null || val === undefined) return <span className="text-slate-400 italic text-xs">—</span>;
          return (
            <div className="px-2.5 py-1 bg-slate-50 border border-slate-200/60 rounded-lg font-mono text-xs text-slate-700 min-w-[100px] text-right shadow-sm inline-block">
              {isNum ? formatCurrency(val) : String(val)}
            </div>
          );
        }
      },
      {
        accessorKey: 'file2_value',
        header: `Value in ${fileBName}`,
        cell: ({ row }) => {
          const val = row.original.file2_value;
          const isNum = row.original.comparison_type === 'currency' || row.original.comparison_type === 'number';
          if (val === null || val === undefined) return <span className="text-slate-400 italic text-xs">—</span>;
          return (
            <div className="px-2.5 py-1 bg-indigo-50/50 border border-indigo-100 rounded-lg font-mono text-xs text-indigo-900 min-w-[100px] text-right shadow-sm inline-block">
              {isNum ? formatCurrency(val) : String(val)}
            </div>
          );
        }
      },
      {
        accessorKey: 'difference',
        header: 'Difference',
        cell: ({ row }) => {
          const val1 = row.original.file1_value;
          const val2 = row.original.file2_value;

          let num1 = parseFloat(String(val1).replace(/,/g, '').replace(/[^\d.-]/g, ''));
          let num2 = parseFloat(String(val2).replace(/,/g, '').replace(/[^\d.-]/g, ''));

          if (isNaN(num1) || isNaN(num2)) {
            return <span className="text-slate-400 text-xs italic">N/A (Text)</span>;
          }

          const diff = num2 - num1;
          const isPos = diff > 0;
          const isZero = Math.abs(diff) < 0.0001;

          const colorClass = isZero ? 'text-slate-500' : isPos ? 'text-emerald-600 font-semibold' : 'text-rose-600 font-semibold';
          const bgClass = isZero ? 'bg-slate-50' : isPos ? 'bg-emerald-50/50' : 'bg-rose-50/50';
          const borderClass = isZero ? 'border-slate-200/60' : isPos ? 'border-emerald-100' : 'border-rose-100';

          return (
            <div className={`px-2.5 py-1 ${bgClass} border ${borderClass} rounded-lg font-mono text-xs ${colorClass} min-w-[85px] text-right shadow-sm inline-block`}>
              {isZero ? '0.00' : `${isPos ? '+' : ''}${formatCurrency(diff)}`}
            </div>
          );
        }
      }
    ];
  }, [selectedFileNames]);

  const issuesWithDifferences = useMemo(() => {
    const tolerance = Math.max(0.0001, Number(matchOptions.tolerance) || DEFAULT_TOLERANCE);
    return (reconciliationRun?.issues || []).filter(issue => hasMeaningfulIssueDifference(issue, tolerance));
  }, [reconciliationRun, matchOptions.tolerance]);

  // Counts per type option for the current status tab, so each option says what it will show.
  const typeFilterCounts = useMemo(() => {
    const scoped = reconFilter === 'all' ? issuesWithDifferences : issuesWithDifferences.filter(i => i.status === reconFilter);
    const counts = { all: scoped.length };
    for (const group of ISSUE_TYPE_FILTER_GROUPS) {
      for (const option of group.options) {
        counts[option.value] = scoped.filter(i => issueMatchesTypeFilter(i, option.value)).length;
      }
    }
    return counts;
  }, [issuesWithDifferences, reconFilter]);

  const filteredIssues = useMemo(() => {
    let list = issuesWithDifferences;
    if (mode === 'audit' && reconFilter !== 'all') {
      list = list.filter(i => i.status === reconFilter);
    }
    if (mode === 'audit' && reconTypeFilter !== 'all') {
      list = list.filter(i => issueMatchesTypeFilter(i, reconTypeFilter));
    }
    const targetVal = parseNumericValue(reconDifferenceValue);
    if (reconDifferenceOperator !== 'any' && !isNaN(targetVal)) {
      const targetAbs = Math.abs(targetVal);
      list = list.filter(i => {
        const diff = getIssueDifferenceVal(i);
        if (diff === null || isNaN(diff)) return false;
        const diffAbs = Math.abs(diff);

        if (reconDifferenceOperator === 'greater_than') return diffAbs > targetAbs;
        if (reconDifferenceOperator === 'less_than') return diffAbs < targetAbs;
        if (reconDifferenceOperator === 'equal_to') return Math.abs(diffAbs - targetAbs) < 0.01 || Math.abs(diff - targetVal) < 0.01;
        return true;
      });
    }
    if (reconSearch.trim()) {
      const q = reconSearch.toLowerCase().trim();
      list = list.filter(i =>
        (i.employee_id && String(i.employee_id).toLowerCase().includes(q)) ||
        (i.employee_name && String(i.employee_name).toLowerCase().includes(q)) ||
        (i.field && String(i.field).toLowerCase().includes(q)) ||
        (i.issue_type && String(i.issue_type).toLowerCase().replaceAll('_', ' ').includes(q))
      );
    }
    return list;
  }, [issuesWithDifferences, mode, reconFilter, reconTypeFilter, reconSearch, reconDifferenceOperator, reconDifferenceValue]);

  const visibleReconciliationIssues = useMemo(() => {
    const start = (reconPage - 1) * reconPageSize;
    return filteredIssues.slice(start, start + reconPageSize);
  }, [filteredIssues, reconPage, reconPageSize]);

  const visibleEmployeeIds = useMemo(() => (
    Array.from(new Set(visibleReconciliationIssues.map(issue => issue.employee_id).filter(Boolean)))
  ), [visibleReconciliationIssues]);

  const filteredEmployeeIds = useMemo(() => (
    Array.from(new Set(filteredIssues.map(issue => issue.employee_id).filter(Boolean)))
  ), [filteredIssues]);

  const unmatchedEmployeeIds = useMemo(() => (
    Array.from(new Set(
      (reconciliationRun?.issues || [])
        .filter(issue => issue.issue_type === 'potential_new_hire' || issue.issue_type === 'potential_resignation')
        .map(issue => issue.employee_id)
        .filter(Boolean)
    ))
  ), [reconciliationRun]);

  function selectFilteredEmployees() {
    setSelectedEmployeeIds(prev => new Set([...prev, ...filteredEmployeeIds]));
  }

  function toggleVisibleEmployeeSelection() {
    if (visibleEmployeeIds.length === 0) return;
    const allSelected = visibleEmployeeIds.every(id => selectedEmployeeIds.has(id));
    setSelectedEmployeeIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        visibleEmployeeIds.forEach(id => next.delete(id));
      } else {
        visibleEmployeeIds.forEach(id => next.add(id));
      }
      return next;
    });
  }

  function handleBulkAction(action) {
    if (!reconciliationRun?.id || filteredIssues.length === 0) return;
    const target = ACTION_STATUS[action];
    if (action === 'approve' && bulkApproveBlock) {
      toast.error(bulkApproveBlock);
      return;
    }
    setDecisionRequest({
      action,
      issueIds: filteredIssues.map(i => i.id),
      count: filteredIssues.length,
      alreadyInStatus: filteredIssues.filter(i => i.status === target).length,
      summary: summarizeBulk(filteredIssues.filter(i => i.status !== target)),
    });
  }

  const bulkApproveBlock = useMemo(() => bulkApprovalBlock(filteredIssues), [filteredIssues]);

  async function applyBulkDecision(request, note) {
    const runId = reconciliationRun?.id;
    if (!runId) return false;
    setLoadingBulk(true);
    try {
      const run = await applyBulkReconciliationAction(runId, request.issueIds, request.action, note, reviewerName.trim());
      setReconciliationRun(run);
      setReconciliationExport(null);
      setReconPage(1);
      const changed = request.count - request.alreadyInStatus;
      toast.success(`Marked ${formatNumber(changed)} issue${changed === 1 ? '' : 's'} as ${ACTION_STATUS[request.action]}`);
      return true;
    } catch (error) {
      toast.error(error?.response?.data?.detail || 'Failed to apply action to issues');
      return false;
    } finally {
      setLoadingBulk(false);
    }
  }

  const approvedIssueCount = reconciliationRun?.status_counts?.approved || 0;
  const roleDifferenceCount = reconciliationRun?.type_counts?.rank_change || 0;
  const columnsReady = file1ColumnsFileId === file1 && file2ColumnsFileId === file2;
  const canRun = file1 && file2 && columnsReady && matchOptions.idCol1 && matchOptions.idCol2 && activeMappings.length > 0;

  return (
    <div className="space-y-5">

      {/* ── Header + mode selector ───────────────────────────────────────── */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-base font-semibold text-slate-900">Compare &amp; Audit</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            {mode === 'audit'
              ? 'Audit two payroll files and review every difference.'
              : 'Compare chosen columns from two files side by side.'}
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={() => setShowColDefsManager(true)}
            className="btn btn-secondary text-xs inline-flex items-center gap-1.5"
            title="Teach the app which column names belong to which payroll field"
          >
            <Settings className="h-3.5 w-3.5" /> Column definitions
          </button>
          <ModeTabBar
            mode={mode}
            onChange={next => {
              setMode(next);
              mappingFilePair.current = '';
            }}
          />
        </div>
      </div>

      {/* ── Setup ───────────────────────────────────────────────────────── */}
      {setupCollapsed && result ? (
        <div className="card px-5 py-3 flex flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="font-medium text-slate-900 truncate">{selectedFileNames.fileA || 'File 1'}</span>
            <ArrowLeftRight className="h-3.5 w-3.5 text-slate-400 shrink-0" />
            <span className="font-medium text-slate-900 truncate">{selectedFileNames.fileB || 'File 2'}</span>
          </div>
          <p className="text-xs text-slate-500">
            {mode === 'audit' ? (AUDIT_TYPES.find(t => t.value === auditType)?.label || 'Payroll audit') : 'Column comparison'}
            {' · '}{formatNumber(activeMappings.length)} field{activeMappings.length === 1 ? '' : 's'}
            {' · '}tolerance {Number(matchOptions.tolerance) || DEFAULT_TOLERANCE}
            {mode === 'audit' && breakdownFile && ` · breakdown: ${files.find(f => f.id === breakdownFile)?.filename || 'selected'}`}
          </p>
          <div className="ml-auto flex items-center gap-2">
            <button type="button" onClick={() => setSetupCollapsed(false)} className="btn btn-secondary text-xs">Change setup</button>
            <button type="button" onClick={() => handleRun()} disabled={loading || !canRun} className="btn btn-primary text-xs">
              {loading ? (mode === 'audit' ? 'Auditing…' : 'Comparing…') : 'Re-run'}
            </button>
          </div>
        </div>
      ) : (
      <div className="card">
        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[1, 2].map(n => {
              const fileId = n === 1 ? file1 : file2;
              const setFile = n === 1 ? setFile1 : setFile2;
              const columns = n === 1 ? file1Columns : file2Columns;
              const label = n === 1 ? file1Label : file2Label;
              const setLabel = n === 1 ? setFile1Label : setFile2Label;
              const idValue = matchOptions[`idCol${n}`];
              const nameValue = matchOptions[`nameCol${n}`];
              const meta = files.find(f => f.id === fileId);
              // Column choices stay folded away unless one is needed.
              const open = showFileOptions || (fileId && columns.length > 0 && !idValue);
              return (
                <div key={n} className="rounded-xl border border-slate-200 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-widest text-slate-400">File {n}</span>
                    {fileId && (
                      <button type="button" onClick={() => setShowFileOptions(v => !v)} className="text-xs font-medium text-blue-600 hover:text-blue-800">
                        {open ? 'Hide columns' : 'Edit columns'}
                      </button>
                    )}
                  </div>
                  <select value={fileId} onChange={e => { setFile(e.target.value); mappingFilePair.current = ''; }} className="input" aria-label={`File ${n}`}>
                    <option value="">Select file…</option>
                    {files.map(f => <option key={f.id} value={f.id}>{f.filename}</option>)}
                  </select>
                  {meta?.sheet_names?.length > 1 && (
                    <FormField label="Worksheet" tooltip="Choose which worksheet from this Excel workbook to compare.">
                      <select value={meta.selected_sheet} onChange={e => handleComparisonSheetChange(fileId, e.target.value)} className="input">
                        {meta.sheet_names.map(sheet => <option key={sheet} value={sheet}>{sheet}</option>)}
                      </select>
                    </FormField>
                  )}
                  {fileId && !open && (
                    <p className="text-xs text-slate-500">
                      Employee ID <span className="font-medium text-slate-700">{idValue || '—'}</span>
                      {mode === 'audit' && <> · Name <span className="font-medium text-slate-700">{nameValue || 'none'}</span></>}
                    </p>
                  )}
                  {fileId && open && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <FormField label="Employee ID column" tooltip={n === 1 ? 'Column that uniquely identifies each employee in this file.' : 'Must correspond to the same employees as File 1.'}>
                        <select value={idValue} onChange={e => setMatchOptions(prev => ({ ...prev, [`idCol${n}`]: e.target.value }))} className="input">
                          <option value="">Select ID column…</option>
                          {columns.map(col => <option key={col} value={col}>{col}</option>)}
                        </select>
                      </FormField>
                      {mode === 'audit' && (
                        <FormField label="Name column" tooltip="Optional. Used for name checks and to link employees whose IDs differ.">
                          <select value={nameValue} onChange={e => setMatchOptions(prev => ({ ...prev, [`nameCol${n}`]: e.target.value }))} className="input">
                            <option value="">No name column</option>
                            {columns.map(col => <option key={col} value={col}>{col}</option>)}
                          </select>
                        </FormField>
                      )}
                      <div className="sm:col-span-2">
                        <FormField label="Label in reports" tooltip="Name used for this file in the results and exports.">
                          <input type="text" value={label} onChange={e => setLabel(e.target.value)} className="input text-xs" placeholder={meta?.filename || (n === 1 ? 'e.g. HR File' : 'e.g. Payroll File')} />
                        </FormField>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {mode === 'audit' && <AuditTypeSwitch value={auditType} onChange={setAuditType} />}
            <button
              type="button"
              onClick={() => setShowSettings(v => !v)}
              className={`text-xs font-medium inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 transition-colors ${showSettings ? 'bg-slate-100 text-slate-900' : 'text-slate-600 hover:bg-slate-50'}`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Settings
              <span className="font-normal text-slate-400">
                tolerance {matchOptions.tolerance === '' ? '—' : matchOptions.tolerance}
                {mode === 'audit' && breakdownFile ? ' · breakdown file' : ''}
              </span>
            </button>
          </div>

          {showSettings && (
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-3">
                <label className="flex items-center gap-1.5 text-sm text-slate-800">
                  <span className="font-medium">Numeric tolerance</span>
                  <FieldTooltip label="Numeric tolerance" text="Differences up to and including this amount are treated as equal and not flagged." />
                  <input type="number" min="0" step="0.01" value={matchOptions.tolerance}
                    onChange={e => setMatchOptions(prev => ({ ...prev, tolerance: e.target.value }))}
                    className="input w-24 ml-auto" />
                </label>
                <label className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={matchOptions.normalizeIds}
                    onChange={e => setMatchOptions(prev => ({ ...prev, normalizeIds: e.target.checked }))}
                    className="rounded border-slate-300"
                  />
                  <span className="text-slate-800 font-medium">Normalize IDs</span>
                  <FieldTooltip label="Normalize IDs" text="Strips formatting from ID values so EMP-00123 and 123 can still match." />
                </label>
              </div>
              {mode === 'audit' && (
                <div className="md:col-span-2 space-y-2">
                  <p className="text-xs text-slate-500">
                    <span className="font-medium text-slate-800">Allowance &amp; deduction breakdown</span> (optional) — one row per employee for{' '}
                    {selectedFileNames.fileA || 'File 1'}. Investigations check it against that file's totals and trace differences item by item.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <select value={breakdownFile} onChange={e => setBreakdownFile(e.target.value)} className="input" aria-label="Breakdown file">
                      <option value="">No breakdown file</option>
                      {files.filter(f => f.id !== file1 && f.id !== file2).map(f => <option key={f.id} value={f.id}>{f.filename}</option>)}
                    </select>
                    {breakdownFile && (
                      <select value={breakdownIdCol} onChange={e => setBreakdownIdCol(e.target.value)} className="input" aria-label="Breakdown employee ID column">
                        <option value="">ID column: detect automatically</option>
                        {breakdownColumns.map(col => <option key={col} value={col}>ID column: {col}</option>)}
                      </select>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {mode === 'audit' && (
          <div className="border-t border-slate-100 px-5 py-4 space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {auditMappings.length > 0 ? (
                <>
                  <p className="text-sm text-slate-800">
                    <span className="font-semibold">{formatNumber(auditMappings.length)}</span> field{auditMappings.length === 1 ? '' : 's'} will be compared
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {Object.entries(auditMappings.reduce((acc, m) => {
                      const cat = CAT_LABEL[m.category] ? m.category : 'auto';
                      acc[cat] = (acc[cat] || 0) + 1;
                      return acc;
                    }, {})).map(([cat, count]) => (
                      <span key={cat} className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                        <span className={`h-2 w-2 rounded-full ${CAT_DOT[cat]}`} />{CAT_LABEL[cat]} {count}
                      </span>
                    ))}
                  </div>
                  <button type="button" onClick={() => setShowColumnClassification(v => !v)} className="text-xs font-medium text-blue-600 hover:text-blue-800">
                    {showColumnClassification ? 'Hide fields' : 'Review fields'}
                  </button>
                </>
              ) : (
                <p className="text-sm text-slate-500">
                  {file1 && file2 && file1Columns.length > 0 && file2Columns.length > 0
                    ? 'No matching fields found for this audit type. Try another audit type or other files.'
                    : 'Choose two files to see which fields will be compared.'}
                </p>
              )}
              <button onClick={() => handleRun()} disabled={loading || !canRun} className="btn btn-primary px-6 ml-auto">
                {loading ? 'Auditing…' : 'Start Audit'}
              </button>
            </div>

            {showColumnClassification && auditMappings.length > 0 && (
              <ColumnClassificationPanel
                mappings={auditMappings}
                file1Columns={file1Columns}
                file2Columns={file2Columns}
                onChangeCategoryOverride={handleCategoryOverride}
                onChangeThreshold={handleThresholdOverride}
                onChangeFile1Column={handleFile1ColumnOverride}
                onChangeFile2Column={handleFile2ColumnOverride}
                onChangeFieldLabel={handleFieldLabelOverride}
                onRemoveMapping={handleRemoveAuditMapping}
                onAddMapping={handleAddAuditMapping}
                onResetMappings={handleResetAuditMappings}
              />
            )}

            {undetectedCols.length > 0 && (
              <UndetectedColumnsPanel
                rows={undetectedCols}
                onChange={handleUndetectedColChange}
                onAddToAudit={handleAddUndetectedToAudit}
                onSaveToConfig={handleSaveUndetectedToConfig}
                saving={savingColDef}
              />
            )}
          </div>
        )}

        {/* ── Column Comparison mode config ────────────────────────────────── */}
        {mode === 'column' && (
          <div className="border-t border-slate-100 p-5 space-y-4">
            <SectionHeading
              title="Column Pairs"
              subtitle="Pair a column from File 1 with a column in File 2 for each field you want to compare."
            />

            <ColumnClassificationPanel
              mappings={columnMappings}
              file1Columns={file1Columns}
              file2Columns={file2Columns}
              onChangeCategoryOverride={(i, cat) => updateColumnMapping(i, 'category', cat)}
              onChangeThreshold={(i, th) => updateColumnMapping(i, 'threshold', th)}
              onChangeFile1Column={(i, col) => updateColumnMapping(i, 'file1', col)}
              onChangeFile2Column={(i, col) => updateColumnMapping(i, 'file2', col)}
              onChangeFieldLabel={(i, label) => updateColumnMapping(i, 'label', label)}
              onRemoveMapping={removeColumnMapping}
              onAddMapping={addColumnMapping}
              onResetMappings={() => setColumnMappings([createEmptyMapping()])}
            />

            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={addColumnMapping} className="btn btn-secondary text-xs">
                + Add column pair
              </button>
              <button
                type="button"
                onClick={() => {
                  const inferred = inferPayrollMappingsForType(file1Columns, file2Columns, 'full', mergedCatalog);
                  if (inferred.length > 0) {
                    setColumnMappings(inferred);
                    toast.success(`Auto-detected ${inferred.length} column pair(s)`);
                  } else {
                    toast.error('No matching columns could be auto-detected');
                  }
                }}
                disabled={!file1 || !file2}
                className="btn btn-secondary text-xs text-blue-600 hover:text-blue-800 hover:bg-blue-50 border-blue-200 disabled:opacity-40 disabled:hover:bg-transparent"
              >
                Auto-detect column pairs
              </button>
              <button
                type="button"
                onClick={() => {
                  setColumnMappings([createEmptyMapping()]);
                  toast.success('Column pairs cleared');
                }}
                className="btn btn-secondary text-xs text-rose-600 hover:text-rose-800 hover:bg-rose-50 border-rose-200"
              >
                Clear all
              </button>
              <button onClick={() => handleRun()} disabled={loading || !canRun} className="btn btn-primary text-xs px-6">
                {loading ? 'Comparing…' : 'Run Comparison'}
              </button>
            </div>
          </div>
        )}
      </div>
      )}

      {/* ── Error card ────────────────────────────────────────────────────── */}
      {errorDetails && (
        <div className="card p-4 border border-rose-200 bg-rose-50/60 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-rose-800">{errorDetails.title}</h2>
              <p className="text-sm text-rose-700 mt-1">{errorDetails.message}</p>
              <p className="text-xs text-rose-600 mt-1">
                {errorDetails.backend_code ? `HTTP ${errorDetails.backend_code}` : 'No HTTP status'} • {new Date(errorDetails.timestamp).toLocaleString()}
              </p>
            </div>
            <button onClick={clearErrorDetails} className="btn btn-secondary text-xs">Dismiss</button>
          </div>
          <details className="rounded-md border border-rose-200 bg-white p-3">
            <summary className="text-xs font-medium text-rose-700 cursor-pointer">Request context</summary>
            <pre className="mt-2 text-[11px] leading-5 text-slate-700 whitespace-pre-wrap break-words">
              {JSON.stringify(errorDetails.request_context, null, 2)}
            </pre>
          </details>
        </div>
      )}

      {/* ── Results ───────────────────────────────────────────────────────── */}
      {result?.type === 'employee-data' && result.summary && (() => {
        const fileIdFor = n => (n === 1 ? file1 : file2);
        const hasDataQuality = [1, 2].some(n =>
          (mode === 'audit' && ((result.summary?.[`missing_basic_salary_count_file${n}`] || 0) > 0 || basicSalaryDropStatus[fileIdFor(n)]))
          || result.summary?.[`missing_id_count_file${n}`] > 0
          || result.duplicate_id_samples?.[`file${n}`]?.length > 0);
        const openCount = issuesWithDifferences.filter(i => i.status === 'open').length;
        const tabs = [
          reconciliationRun && {
            value: 'review',
            label: mode === 'audit' ? 'Review differences' : 'Differences',
            count: mode === 'audit' ? openCount : issuesWithDifferences.length,
          },
          { value: 'summary', label: 'Summary' },
          mode === 'audit' && { value: 'coverage', label: 'Missing employees', count: (result.summary.only_in_file1 || 0) + (result.summary.only_in_file2 || 0) },
          hasDataQuality && { value: 'quality', label: 'Data quality', warn: true },
        ].filter(Boolean);
        const activeTab = tabs.some(t => t.value === resultsTab) ? resultsTab : tabs[0].value;
        const downloads = Object.entries(result.files_created || {});

        return (
        <div className="space-y-4">

          {/* Summary metrics — both modes */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
            <MetricCard title="Matched Employees" value={formatNumber(result.summary.matched)} subtitle={`${selectedFileNames.fileA} vs ${selectedFileNames.fileB}`} tone="blue" />
            <MetricCard title="Employees With Differences" value={formatNumber(result.summary.employees_with_differences)} subtitle={`${formatNumber(result.summary.field_differences)} field-level mismatches`} tone="amber" />
            <MetricCard title={`Only In ${selectedFileNames.fileA}`} value={formatNumber(result.summary.only_in_file1)} subtitle={`Employees missing from ${selectedFileNames.fileB}`} tone="rose" />
            <MetricCard title={`Only In ${selectedFileNames.fileB}`} value={formatNumber(result.summary.only_in_file2)} subtitle={`Employees missing from ${selectedFileNames.fileA}`} tone="green" />
          </div>

          <MatchDetails matching={result.matching_columns} names={result.name_columns} />

          {/* Tabs: one view at a time instead of one long page */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="inline-flex max-w-full overflow-x-auto rounded-xl bg-slate-100 p-1 gap-1">
              {tabs.map(tab => {
                const active = activeTab === tab.value;
                return (
                  <button
                    key={tab.value}
                    type="button"
                    onClick={() => setResultsTab(tab.value)}
                    className={`px-4 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap inline-flex items-center gap-2 transition-all ${active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-800'}`}
                  >
                    {tab.warn && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />}
                    {tab.label}
                    {tab.count != null && (
                      <span className={`rounded-md px-1.5 py-0.5 text-[11px] tabular-nums ${active ? 'bg-blue-50 text-blue-700' : 'bg-slate-200/70 text-slate-500'}`}>
                        {formatNumber(tab.count)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {mode === 'audit' && reconciliationRun && (
                <button
                  onClick={handleExportApprovedUpdates}
                  disabled={exportingReconciliation || approvedIssueCount === 0}
                  className="btn btn-primary text-xs disabled:opacity-40"
                  title={approvedIssueCount === 0 ? 'Approve differences first' : undefined}
                >
                  {exportingReconciliation ? 'Exporting…' : `Export approved HR updates${approvedIssueCount ? ` (${formatNumber(approvedIssueCount)})` : ''}`}
                </button>
              )}
              {(downloads.length > 0 || reconciliationRun) && (
                <MenuButton label={<><Download className="h-3.5 w-3.5" /> Downloads</>}>
                  {downloads.map(([name, id]) => (
                    <MenuItem key={name} onClick={() => handleDownloadResult(typeof id === 'object' ? id.file_id : id)}>
                      <Download className="h-3 w-3 text-slate-400" /> {auditFileDisplayName(name)}
                    </MenuItem>
                  ))}
                  {reconciliationRun && (
                    <MenuItem onClick={handleExportRoleDifferences} disabled={exportingRoleDifferences || roleDifferenceCount === 0}>
                      <Download className="h-3 w-3 text-slate-400" /> {exportingRoleDifferences ? 'Exporting…' : `Role differences (${formatNumber(roleDifferenceCount)})`}
                    </MenuItem>
                  )}
                </MenuButton>
              )}
            </div>
          </div>

          {activeTab === 'summary' && <AIAuditPanel audit={result.ai_audit} />}

          {/* Where the money differs */}
          {activeTab === 'summary' && (
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
            {mode === 'audit' && (
              <div className="card p-5 xl:col-span-2 space-y-4">
                <SectionHeading title="Differences by Field" subtitle="Fields with the largest total difference first." />
                <FieldImpactChart fieldSummary={result.analytics?.field_summary} />
              </div>
            )}
            <div className={`card p-5 space-y-4 self-start ${mode === 'column' ? 'xl:col-span-3' : ''}`}>
              <SectionHeading title="Payroll Impact" subtitle={`${formatNumber(result.analytics?.numeric_fields_compared || 0)} numeric fields compared`} />
              <div>
                <div className="text-xs text-slate-500">Total absolute variance</div>
                <div className="text-2xl font-semibold text-slate-900 mt-0.5">{formatCurrency(result.analytics?.total_abs_difference || 0)}</div>
              </div>
              {result.analytics?.largest_variance_field && (
                <div className="pt-4 border-t border-slate-100">
                  <div className="text-xs text-slate-500">Largest variance field</div>
                  <div className="text-base font-semibold text-slate-900 mt-0.5">{result.analytics.largest_variance_field.field}</div>
                  <div className="text-xs text-slate-600 mt-0.5">
                    {formatCurrency(result.analytics.largest_variance_field.total_abs_difference || 0)} across {formatNumber(result.analytics.largest_variance_field.affected_employees || 0)} employees
                  </div>
                </div>
              )}
            </div>
          </div>
          )}

          {/* Who is in which file */}
          {activeTab === 'coverage' && mode === 'audit' && (() => {
            const pairs = result.id_mismatch_candidates || [];
            const paired1 = new Set(pairs.map(p => String(p.file1_id)));
            const paired2 = new Set(pairs.map(p => String(p.file2_id)));
            return (
              <div className="space-y-4">
                <div className="card p-5 space-y-3">
                  <SectionHeading title="Employees in only one file" subtitle="Usually new hires and leavers, or the same person under a different ID." />
                  <StackedPresenceBar summary={result.summary} file1Name={selectedFileNames.fileA} file2Name={selectedFileNames.fileB} />
                </div>
                <IdMismatchCard
                  pairs={pairs}
                  file1Name={selectedFileNames.fileA}
                  file2Name={selectedFileNames.fileB}
                  nameMatched={result.audit_match_mode === 'name_for_unmatched'}
                  onMatchByName={unmatchedEmployeeIds.length > 0 ? handleRunNameBasedAudit : null}
                  busy={runningNameAudit || loading}
                />
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <EmployeeListCard
                    title={`Only in ${selectedFileNames.fileA}`}
                    rows={result.presence_preview?.only_in_file1}
                    dotClass="bg-amber-500"
                    downloadId={result.files_created?.only_in_file1}
                    onDownload={handleDownloadResult}
                    pairedIds={paired1}
                  />
                  <EmployeeListCard
                    title={`Only in ${selectedFileNames.fileB}`}
                    rows={result.presence_preview?.only_in_file2}
                    dotClass="bg-rose-500"
                    downloadId={result.files_created?.only_in_file2}
                    onDownload={handleDownloadResult}
                    pairedIds={paired2}
                  />
                </div>
              </div>
            );
          })()}

          {/* Rows that need attention before the numbers can be trusted */}
          {activeTab === 'quality' && (
            <div className="space-y-4">
              {[1, 2].map(n => {
                const fileId = n === 1 ? file1 : file2;
                const fileName = n === 1 ? selectedFileNames.fileA : selectedFileNames.fileB;
                const basicCount = mode === 'audit' ? (result.summary?.[`missing_basic_salary_count_file${n}`] || 0) : 0;
                const basicRows = result[`missing_basic_salary_sample_file${n}`] || [];
                const basicColumn = String(result.basic_salary_columns?.[`file${n}`] || 'basic salary').trim();
                const dropStatus = basicSalaryDropStatus[fileId];
                const idCount = result.summary?.[`missing_id_count_file${n}`] || 0;
                const idRows = result[`missing_id_sample_file${n}`] || [];
                const blankRows = idRows.filter(r => r.blank_row).length;
                const idAndBasic = result.missing_id_and_basic_count?.[`file${n}`] || 0;
                const duplicates = result.duplicate_id_samples?.[`file${n}`] || [];
                if (!basicCount && !dropStatus && !idCount && !duplicates.length) return null;
                const dropping = droppingBasicSalaryFile === fileId;
                const download = id => id && (
                  <button type="button" onClick={() => handleDownloadResult(id)} className="text-xs font-medium text-blue-600 hover:text-blue-800 inline-flex items-center gap-1">
                    <Download className="h-3 w-3" /> Download
                  </button>
                );
                return (
                  <div key={n} className="card divide-y divide-slate-100">
                    <div className="px-5 py-3">
                      <h3 className="text-sm font-semibold text-slate-900">{fileName}</h3>
                      <p className="text-xs text-slate-500">Rows that could not be compared cleanly. Fix or drop them, then re-run.</p>
                    </div>

                    {(basicCount > 0 || dropStatus) && (
                      <div className="p-5 space-y-3">
                        <div className="flex flex-wrap items-start gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-800">
                              {basicCount > 0
                                ? <>{formatNumber(basicCount)} row{basicCount === 1 ? '' : 's'} with a blank or zero <span className="font-mono text-xs">{basicColumn}</span></>
                                : 'Blank basic salary rows'}
                            </p>
                            {dropStatus?.state === 'completed' && (
                              <p className="text-xs text-emerald-700 mt-0.5">Dropped {formatNumber(dropStatus.removedCount)} row{dropStatus.removedCount === 1 ? '' : 's'} from the file{basicCount ? '' : '; none remain'}.</p>
                            )}
                            {dropStatus?.state === 'dropping' && <p className="text-xs text-amber-700 mt-0.5">Dropping rows and re-running the audit…</p>}
                            {dropStatus?.state === 'failed' && <p className="text-xs text-rose-700 mt-0.5">Could not drop the rows: {dropStatus.message}</p>}
                            {basicCount > 0 && !dropStatus && <p className="text-xs text-slate-500 mt-0.5">Dropping removes them from the uploaded file and re-runs the audit.</p>}
                          </div>
                          <div className="ml-auto flex items-center gap-3">
                            {download(result.files_created?.[`missing_basic_salary_file${n}`])}
                            {basicCount > 0 && (
                              <button
                                type="button"
                                onClick={() => handleDropBlankBasicSalary(n)}
                                disabled={dropping || loading}
                                className="btn text-xs text-white bg-rose-600 hover:bg-rose-700 inline-flex items-center gap-1.5 disabled:opacity-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {dropping ? 'Dropping…' : `Drop ${formatNumber(basicCount)} row${basicCount === 1 ? '' : 's'}`}
                              </button>
                            )}
                          </div>
                        </div>
                        {basicRows.length > 0 && (
                          <RowsTable
                            maxHeight="max-h-64"
                            rows={basicRows}
                            columns={[
                              { key: 'row', label: 'Row', className: 'w-16', render: r => <span className="text-slate-400 tabular-nums">{r.row_number}</span> },
                              { key: 'id', label: 'Employee ID', className: 'w-32', render: r => <span className="font-mono text-slate-600">{r.employee_id ?? '—'}</span> },
                              { key: 'name', label: 'Name', render: r => <span className="text-slate-800">{r.employee_name || '—'}</span> },
                              { key: 'basic', label: basicColumn, align: 'right', className: 'w-32', render: r => <span className="font-mono text-rose-600">{r.basic_salary ?? 'blank'}</span> },
                            ]}
                          />
                        )}
                      </div>
                    )}

                    {idCount > 0 && (
                      <div className="p-5 space-y-3">
                        <div className="flex flex-wrap items-start gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-800">{formatNumber(idCount)} row{idCount === 1 ? '' : 's'} without an employee ID</p>
                            <p className="text-xs text-slate-500 mt-0.5">
                              These can't be matched to the other file.
                              {blankRows > 0 && ` ${blankRows === idRows.length && idRows.length === idCount ? 'All' : formatNumber(blankRows)} ${blankRows === 1 ? 'is a blank row' : 'are blank rows'} (no name and nothing filled in).`}
                              {idAndBasic > 0 && basicCount > 0 && ` ${idAndBasic === idCount ? 'All of them' : formatNumber(idAndBasic)} also ${idAndBasic === 1 ? 'has' : 'have'} a blank basic salary, so dropping those rows removes ${idAndBasic === idCount ? 'them' : 'those'} too.`}
                              {idAndBasic === idCount && basicCount > 0 && ' They are the rows listed above.'}
                            </p>
                          </div>
                          <div className="ml-auto">{download(result.files_created?.[`missing_ids_file${n}`])}</div>
                        </div>
                        {idRows.length > 0 && !(basicCount > 0 && idAndBasic === idCount) && (
                          <RowsTable
                            maxHeight="max-h-64"
                            rows={idRows}
                            columns={[
                              { key: 'row', label: 'Row', className: 'w-16', render: r => <span className="text-slate-400 tabular-nums">{r.row_number ?? '—'}</span> },
                              { key: 'name', label: 'Name', className: 'w-56', render: r => <span className="text-slate-800">{r.name || '—'}</span> },
                              {
                                key: 'content', label: 'What the row contains', render: r => (r.blank_row
                                  ? <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">Blank row{r.preview?.length ? ` · ${r.preview[0]}` : ''}</span>
                                  : <span className="text-slate-500">{(r.preview || []).join(' · ') || '—'}{r.filled_cells > 3 ? ` · +${r.filled_cells - 3} more` : ''}</span>),
                              },
                            ]}
                          />
                        )}
                      </div>
                    )}

                    {duplicates.length > 0 && (
                      <div className="p-5 space-y-2">
                        <p className="text-sm font-medium text-slate-800">{formatNumber(duplicates.length)} duplicate employee ID{duplicates.length === 1 ? '' : 's'}</p>
                        <div className="flex flex-wrap gap-1.5">
                          {duplicates.map(id => <span key={id} className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600">{id}</span>)}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Reconciliation workbench */}
          {activeTab === 'review' && reconciliationRun && (() => {
            const pageCount = Math.max(1, Math.ceil(filteredIssues.length / reconPageSize));
            const totalIssues = (reconciliationRun.issues || []).length;
            const pagerButton = 'px-2 py-1 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-white';
            const bulkButton = 'text-xs px-2.5 py-1 rounded-md border bg-white font-medium disabled:opacity-40 transition-colors';
            const rowAction = 'h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-md border bg-white transition-colors disabled:opacity-40';
            // Status is shown only on the "All" tab; on a status tab every row has the same one.
            const showStatus = mode === 'audit' && reconFilter === 'all';
            // Notes only appear when a row on this page has one; otherwise the column is empty space.
            const showNotes = visibleReconciliationIssues.some(i => issueNote(i)
              || (mode === 'audit' && i.status !== 'open' && (i.decided_by || i.decision_note)));
            const columnCount = 7 + (showStatus ? 1 : 0) + (showNotes ? 1 : 0);

            return (
              <div className="card divide-y divide-slate-100">
                {/* Filters */}
                <div className="px-5 py-3 bg-slate-50/60 flex flex-wrap items-center gap-2">
                  {mode === 'audit' && (
                    <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-medium">
                      {['open', 'approved', 'rejected', 'ignored', 'all'].map(status => {
                        const count = status === 'all'
                          ? issuesWithDifferences.length
                          : issuesWithDifferences.filter(issue => issue.status === status).length;
                        const isActive = reconFilter === status;
                        return (
                          <button
                            key={status}
                            type="button"
                            onClick={() => { setReconFilter(status); setReconPage(1); }}
                            className={`px-2.5 py-1 rounded-md capitalize transition-colors ${isActive
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-500 hover:text-slate-800'
                            }`}
                          >
                            {status} <span className={isActive ? 'text-white/70' : 'text-slate-400'}>{formatNumber(count)}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="relative">
                    <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      placeholder="Search ID, name, field…"
                      value={reconSearch}
                      onChange={e => { setReconSearch(e.target.value); setReconPage(1); }}
                      className="input text-xs w-56 py-1.5 pl-8"
                    />
                  </div>

                  {mode === 'audit' && (
                    <select
                      value={reconTypeFilter}
                      onChange={e => { setReconTypeFilter(e.target.value); setReconPage(1); }}
                      className="input text-xs w-56 py-1.5"
                    >
                      <option value="all">All issue types ({formatNumber(typeFilterCounts.all || 0)})</option>
                      {ISSUE_TYPE_FILTER_GROUPS.map(group => (
                        <optgroup key={group.label} label={group.label}>
                          {group.options.map(option => {
                            const count = typeFilterCounts[option.value] || 0;
                            return (
                              <option key={option.value} value={option.value} disabled={count === 0 && reconTypeFilter !== option.value}>
                                {option.label} ({formatNumber(count)})
                              </option>
                            );
                          })}
                        </optgroup>
                      ))}
                    </select>
                  )}

                  <select
                    value={reconDifferenceOperator}
                    onChange={e => { setReconDifferenceOperator(e.target.value); setReconPage(1); }}
                    className="input text-xs w-40 py-1.5"
                  >
                    <option value="any">Any difference</option>
                    <option value="greater_than">Difference greater than</option>
                    <option value="less_than">Difference less than</option>
                    <option value="equal_to">Difference equal to</option>
                  </select>
                  {reconDifferenceOperator !== 'any' && (
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={reconDifferenceValue}
                      onChange={e => { setReconDifferenceValue(e.target.value); setReconPage(1); }}
                      placeholder="Amount"
                      className="input text-xs w-28 py-1.5"
                    />
                  )}

                </div>

                {/* Selection and bulk actions */}
                {filteredIssues.length > 0 && (
                  <div className="px-5 py-2.5 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                    {selectedEmployeeIds.size === 0 && (
                      <div className="flex items-center gap-3">
                        <span className="text-slate-500">{formatNumber(filteredIssues.length)} issue{filteredIssues.length === 1 ? '' : 's'}</span>
                        <button
                          type="button"
                          onClick={selectFilteredEmployees}
                          disabled={filteredEmployeeIds.length === 0}
                          className="text-blue-600 hover:text-blue-800 disabled:opacity-40 font-medium"
                        >
                          Select all employees
                        </button>
                      </div>
                    )}
                    {selectedEmployeeIds.size > 0 && (
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-800">{selectedEmployeeIds.size} employee{selectedEmployeeIds.size === 1 ? '' : 's'} selected</span>
                        <button
                          type="button"
                          onClick={() => handleOpenInvestigation(Array.from(selectedEmployeeIds))}
                          className="btn btn-primary text-xs py-1"
                        >
                          Investigate
                        </button>
                        <button type="button" onClick={() => setSelectedEmployeeIds(new Set())} className="text-slate-500 hover:text-slate-800 font-medium">
                          Clear
                        </button>
                      </div>
                    )}
                    {mode === 'audit' && filteredIssues.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                        <span className="text-slate-500 mr-1">
                          {loadingBulk ? 'Applying…' : `Apply to all ${formatNumber(filteredIssues.length)} shown:`}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleBulkAction('approve')}
                          disabled={loadingBulk || !!bulkApproveBlock || filteredIssues.every(i => i.status === 'approved')}
                          title={bulkApproveBlock || undefined}
                          className={`${bulkButton} border-emerald-200 text-emerald-700 hover:bg-emerald-50`}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => handleBulkAction('reject')}
                          disabled={loadingBulk || filteredIssues.every(i => i.status === 'rejected')}
                          className={`${bulkButton} border-rose-200 text-rose-700 hover:bg-rose-50`}
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          onClick={() => handleBulkAction('ignore')}
                          disabled={loadingBulk || filteredIssues.every(i => i.status === 'ignored')}
                          className={`${bulkButton} border-slate-200 text-slate-600 hover:bg-slate-50`}
                        >
                          Ignore
                        </button>
                        {reconFilter !== 'open' && (
                          <button
                            type="button"
                            onClick={() => handleBulkAction('reopen')}
                            disabled={loadingBulk || filteredIssues.every(i => i.status === 'open')}
                            className={`${bulkButton} border-blue-200 text-blue-700 hover:bg-blue-50`}
                          >
                            Reopen
                          </button>
                        )}
                        {bulkApproveBlock && (
                          <span className="basis-full text-right text-[11px] text-slate-400">
                            To approve in bulk, search for one field (e.g. Basic Salary) or one employee.
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {reconciliationExport?.files && Object.keys(reconciliationExport.files).length > 0 && (
                  <div className="px-5 py-3 bg-emerald-50/70 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-emerald-900 mr-1">HR update files ready:</span>
                    {Object.entries(reconciliationExport.files).map(([name, meta]) => (
                      <button key={name} onClick={() => handleDownloadResult(meta.file_id)} className="btn btn-secondary text-xs inline-flex items-center gap-1.5">
                        <Download className="h-3 w-3" /> {name} ({formatNumber(meta.records)})
                      </button>
                    ))}
                  </div>
                )}

                <div className="overflow-x-auto">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th className="w-8">
                          <input
                            type="checkbox"
                            title="Select all employees on this page"
                            aria-label="Select all employees on this page"
                            disabled={visibleEmployeeIds.length === 0}
                            checked={visibleEmployeeIds.length > 0 && visibleEmployeeIds.every(id => selectedEmployeeIds.has(id))}
                            onChange={toggleVisibleEmployeeSelection}
                          />
                        </th>
                        {/* .data-table uses a fixed layout, so give columns explicit widths and let Reason take the rest. */}
                        {showStatus && <th className="w-24">Status</th>}
                        <th className="w-44">Employee</th>
                        <th className={showNotes ? 'w-48' : ''}>Field</th>
                        <th className="w-32 text-right" title={reconciliationRun.file1_label || ''}><span className="block truncate">{reconciliationRun.file1_label || 'Original Value'}</span></th>
                        <th className="w-32 text-right" title={reconciliationRun.file2_label || ''}><span className="block truncate">{reconciliationRun.file2_label || 'New Value'}</span></th>
                        <th className="w-28 text-right">Difference</th>
                        {showNotes && <th>Notes</th>}
                        <th className={`${mode === 'audit' ? 'w-48' : 'w-28'} text-right`}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleReconciliationIssues.map(issue => {
                        // Text fields (account numbers, names) are shown as written, never as money.
                        const comparisonType = String(issue.source?.comparison_type || '').toLowerCase();
                        const isTextField = !!comparisonType && !['currency', 'number', 'numeric'].includes(comparisonType);
                        const hasDiff = !isTextField && issue.difference !== null && issue.difference !== undefined && issue.difference !== '' && !isNaN(Number(issue.difference));
                        const parsedOld = isTextField ? NaN : parseNumericValue(issue.old_value);
                        const parsedNew = isTextField ? NaN : parseNumericValue(issue.new_value);
                        const note = issueNote(issue);
                        const isNumeric = hasDiff || (!isNaN(parsedOld) && !isNaN(parsedNew));
                        const diff = hasDiff
                          ? Number(issue.difference)
                          : (!isNaN(parsedOld) && !isNaN(parsedNew) ? parsedNew - parsedOld : null);
                        const isPos = diff > 0;
                        const isZero = diff !== null && Math.abs(diff) < 0.0001;
                        const confidence = Math.round((issue.confidence || 0) * 100);
                        const busy = reconciliationActionId === issue.id;

                        return (
                          <tr key={issue.id}>
                            <td>
                              <input
                                type="checkbox"
                                disabled={!issue.employee_id}
                                checked={!!issue.employee_id && selectedEmployeeIds.has(issue.employee_id)}
                                onChange={() => toggleEmployeeSelection(issue.employee_id)}
                              />
                            </td>
                            {showStatus && (
                              <td>
                                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium capitalize ${STATUS_BADGE[issue.status] || STATUS_BADGE.ignored}`}>
                                  {issue.status}
                                </span>
                              </td>
                            )}
                            <td>
                              <div className="text-xs font-medium text-slate-900 truncate" title={issue.employee_name || ''}>{issue.employee_name || '—'}</div>
                              <div className="text-[11px] text-slate-500 font-mono">{issue.employee_id || 'No ID'}</div>
                            </td>
                            <td>
                              <div className="text-xs font-medium text-slate-800 truncate" title={issue.field || ''}>{issue.field || formatIssueName(issue.issue_type)}</div>
                              <div className="text-[11px] text-slate-400 truncate">
                                {issue.field ? formatIssueName(issue.issue_type) : ''}
                                {confidence < 100 && <span className="text-amber-700">{issue.field ? ' · ' : ''}{confidence}% confidence</span>}
                              </div>
                            </td>
                            <td className="text-right font-mono text-xs text-slate-500 tabular-nums">
                              <span className="block truncate" title={String(issue.old_value ?? '')}>{!isNaN(parsedOld) ? formatCurrency(parsedOld) : (issue.old_value ?? '—')}</span>
                            </td>
                            <td className="text-right font-mono text-xs text-slate-900 tabular-nums">
                              <span className="block truncate" title={String(issue.new_value ?? '')}>{!isNaN(parsedNew) ? formatCurrency(parsedNew) : (issue.new_value ?? '—')}</span>
                            </td>
                            <td className="text-right font-mono text-xs tabular-nums whitespace-nowrap">
                              {isNumeric && diff !== null ? (
                                !isZero && (
                                  <span className={isPos ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
                                    {`${isPos ? '+' : ''}${formatCurrency(diff)}`}
                                  </span>
                                )
                              ) : (
                                <span className="text-slate-400 text-[11px] font-sans">Text</span>
                              )}
                            </td>
                            {showNotes && (
                            <td title={issue.suggested_action || ''}>
                              {note && <div className="text-[11px] text-slate-600 leading-snug">{note}</div>}
                              {mode === 'audit' && issue.status !== 'open' && (issue.decided_by || issue.decision_note) && (
                                <div className={`text-[11px] ${note ? 'mt-1' : ''} leading-snug ${DECISION_TEXT[issue.status] || 'text-slate-600'}`}>
                                  <span className="font-medium capitalize">{issue.status}</span>
                                  {issue.decided_by && ` by ${issue.decided_by}`}
                                  {issue.decided_at && reconciliationRun.created_at && issue.decided_at < reconciliationRun.created_at && ' (earlier run)'}
                                  {issue.decision_note && <>: <span className="text-slate-600">{issue.decision_note}</span></>}
                                </div>
                              )}
                            </td>
                            )}
                            <td>
                              <div className="flex items-center justify-end gap-1">
                                <button
                                  onClick={() => handleOpenInvestigation(issue.employee_id)}
                                  disabled={!issue.employee_id}
                                  className="text-[11px] px-2 h-7 whitespace-nowrap rounded-md font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-40 transition-colors"
                                >
                                  Investigate
                                </button>
                                {mode === 'audit' && (
                                  <>
                                    {issue.status !== 'approved' && (
                                      <button onClick={() => handleReconciliationAction(issue.id, 'approve')} disabled={busy}
                                        title="Approve" aria-label="Approve"
                                        className={`${rowAction} border-emerald-200 text-emerald-700 hover:bg-emerald-50`}>
                                        <Check className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                    {issue.status !== 'rejected' && (
                                      <button onClick={() => handleReconciliationAction(issue.id, 'reject')} disabled={busy}
                                        title="Reject" aria-label="Reject"
                                        className={`${rowAction} border-rose-200 text-rose-700 hover:bg-rose-50`}>
                                        <X className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                    {issue.status !== 'ignored' && (
                                      <button onClick={() => handleReconciliationAction(issue.id, 'ignore')} disabled={busy}
                                        title="Ignore" aria-label="Ignore"
                                        className={`${rowAction} border-slate-200 text-slate-500 hover:bg-slate-50`}>
                                        <EyeOff className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                    {issue.status !== 'open' && (
                                      <button onClick={() => handleReconciliationAction(issue.id, 'reopen')} disabled={busy}
                                        title="Reopen" aria-label="Reopen"
                                        className={`${rowAction} border-blue-200 text-blue-700 hover:bg-blue-50`}>
                                        <RotateCcw className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {visibleReconciliationIssues.length === 0 && (
                        <tr><td colSpan={columnCount} className="text-center py-6 text-sm text-slate-500">No issues match these filters.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Pagination footer */}
                {filteredIssues.length > 0 && (
                  <div className="px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-50/60">
                    <div className="text-slate-500">
                      {formatNumber(((reconPage - 1) * reconPageSize) + 1)}–{formatNumber(Math.min(reconPage * reconPageSize, filteredIssues.length))} of {formatNumber(filteredIssues.length)}
                      {filteredIssues.length < totalIssues && ` (filtered from ${formatNumber(totalIssues)})`}
                    </div>
                    {pageCount > 1 && (
                      <div className="flex items-center gap-1.5">
                        <button type="button" disabled={reconPage === 1} onClick={() => setReconPage(1)} className={pagerButton}>« First</button>
                        <button type="button" disabled={reconPage === 1} onClick={() => setReconPage(p => Math.max(1, p - 1))} className={pagerButton}>‹ Prev</button>
                        <span className="text-slate-600 px-1">Page {reconPage} of {pageCount}</span>
                        <button type="button" disabled={reconPage === pageCount} onClick={() => setReconPage(p => Math.min(pageCount, p + 1))} className={pagerButton}>Next ›</button>
                        <button type="button" disabled={reconPage === pageCount} onClick={() => setReconPage(pageCount)} className={pagerButton}>Last »</button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>
        );
      })()}

      {/* ── Column Definitions Manager modal ───────────────────────────────── */}
      {showColDefsManager && (
        <ColumnDefsManagerModal
          entries={apiColDefs}
          onClose={() => setShowColDefsManager(false)}
          onSaveEntry={addColumnDefinitionEntry}
          onReplaceAll={async (defs) => {
            await replaceColumnDefinitions(defs);
            await loadColumnDefinitions();
          }}
        />
      )}

      {/* ── Employee Investigation modal ────────────────────────────────────── */}
      {investigateEmployeeIds.length > 0 && (
        <EmployeeInvestigationModal
          employeeIds={investigateEmployeeIds}
          activeId={investigateActiveId}
          onSelectTab={setInvestigateActiveId}
          bundles={investigateBundles}
          issueFields={investigateIssueFields}
          loadingIds={investigateLoadingIds}
          investigatingIds={investigatingIds}
          onClose={handleCloseInvestigation}
          onInvestigate={handleRunInvestigation}
          onInvestigateAll={handleRunInvestigationAll}
          onExportDifferences={handleExportInvestigatedDifferences}
          exportingDifferences={exportingInvestigatedDifferences}
          focusGroup={reconTypeFilter === 'allowance_change' ? 'allowances' : (reconTypeFilter === 'group:deductions' || DEDUCTION_TYPES.includes(reconTypeFilter)) ? 'deductions' : null}
          hasBreakdown={!!breakdownFile}
        />
      )}
      {decisionRequest && (
        <DecisionDialog
          request={decisionRequest}
          reviewer={reviewerName}
          onReviewerChange={setReviewerName}
          onCancel={() => setDecisionRequest(null)}
          onConfirm={confirmDecision}
          busy={loadingBulk || !!reconciliationActionId}
        />
      )}
      {detailedExportPreview && (
        <DetailedExportPreviewModal
          preview={detailedExportPreview}
          onClose={() => setDetailedExportPreview(null)}
          onDownload={handleDownloadDetailedExport}
        />
      )}
    </div>
  );
}
