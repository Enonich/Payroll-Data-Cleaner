import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeftRight, ArrowRight, CheckCircle2, Circle, Eye, FileDown, FileSpreadsheet,
  GitCompare, Sparkles, Upload, Users,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  listFiles,
  getDashboardSummary,
  exportReconciliationReport,
  downloadCsv,
} from '../services/api';

const formatNumber = value => Number(value || 0).toLocaleString();
const formatMoney = value => Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Audit run times are stored in UTC without a zone marker; upload times in local time.
function parseTime(value, utc = true) {
  if (!value) return null;
  const date = new Date(!utc || /[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatWhen(value, utc = true) {
  const date = parseTime(value, utc);
  if (!date) return '—';
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric' })}, ${time}`;
}

function formatSize(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const REVIEW_SEGMENTS = [
  { key: 'approved', label: 'Approved', bar: 'bg-emerald-500', dot: 'bg-emerald-500' },
  { key: 'rejected', label: 'Rejected', bar: 'bg-rose-500', dot: 'bg-rose-500' },
  { key: 'ignored', label: 'Ignored', bar: 'bg-slate-400', dot: 'bg-slate-400' },
  { key: 'open', label: 'Open', bar: 'bg-slate-200', dot: 'bg-slate-300' },
];

const GROUP_COLOR = {
  pay: 'bg-blue-500',
  allowances: 'bg-emerald-500',
  statutory: 'bg-rose-500',
  deductions: 'bg-orange-500',
  details: 'bg-slate-400',
  people: 'bg-violet-500',
};

function Card({ title, subtitle, action, children, className = '' }) {
  return (
    <div className={`card p-5 ${className}`}>
      {(title || action) && (
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            {title && <h2 className="text-sm font-semibold text-slate-900">{title}</h2>}
            {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </div>
  );
}

function StatTile({ label, value, detail, accent }) {
  return (
    <div className="card p-4">
      <div className="flex items-center gap-2 text-xs text-slate-500">
        <span className={`h-2 w-2 rounded-full ${accent}`} />
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">{value}</div>
      {detail && <div className="mt-0.5 text-xs text-slate-500 truncate">{detail}</div>}
    </div>
  );
}

function GettingStarted({ fileCount }) {
  const steps = [
    { done: fileCount >= 2, title: 'Upload two payroll files', text: 'For example last month and this month, or HR and payroll exports.', to: '/upload', cta: 'Upload files' },
    { done: false, title: 'Clean them (optional)', text: 'Normalize staff IDs, amounts and grades before comparing.', to: '/cleaning', cta: 'Open cleaning' },
    { done: false, title: 'Run a payroll audit', text: 'Every difference is listed for you to approve, reject or ignore.', to: '/comparison', cta: 'Start an audit' },
  ];
  return (
    <Card title="Get started" subtitle="Your audit results will appear here after the first payroll audit.">
      <ol className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {steps.map((step, index) => (
          <li key={step.title} className="rounded-xl border border-slate-200 p-4 space-y-2">
            <div className="flex items-center gap-2">
              {step.done ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <Circle className="h-4 w-4 text-slate-300" />}
              <span className="text-xs font-semibold text-slate-400">Step {index + 1}</span>
            </div>
            <p className="text-sm font-medium text-slate-900">{step.title}</p>
            <p className="text-xs text-slate-500">{step.text}</p>
            <Link to={step.to} className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800">
              {step.cta} <ArrowRight className="h-3 w-3" />
            </Link>
          </li>
        ))}
      </ol>
    </Card>
  );
}

export default function Dashboard() {
  const [files, setFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState(null);
  const [reportExport, setReportExport] = useState(null);
  const [exportingReport, setExportingReport] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [fileData, dashboardData] = await Promise.all([listFiles(), getDashboardSummary()]);
        setFiles(fileData.files || []);
        setSummary(dashboardData);
      } catch {
        toast.error('Failed to load dashboard data');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const handleExportReport = async () => {
    const runId = summary?.latest_run?.id;
    if (!runId) return;
    setExportingReport(true);
    try {
      const data = await exportReconciliationReport(runId);
      setReportExport(data);
      toast.success(`Generated ${Object.keys(data.files || {}).length} report file(s)`);
    } catch (error) {
      toast.error(error.response?.data?.detail || 'Failed to export report');
    } finally {
      setExportingReport(false);
    }
  };

  const run = summary?.latest_run;
  const people = summary?.people || {};
  const review = summary?.review || {};
  const groups = summary?.groups || [];
  const maxGroupAmount = Math.max(1, ...groups.map(g => g.amount || 0));
  const maxGroupCount = Math.max(1, ...groups.map(g => g.count || 0));
  const recentFiles = [...files]
    .sort((a, b) => String(b.uploaded_at || '').localeCompare(String(a.uploaded_at || '')))
    .slice(0, 6);

  const quickActions = [
    { label: 'Upload', icon: Upload, to: '/upload' },
    { label: 'Clean', icon: Sparkles, to: '/cleaning' },
    { label: 'Compare', icon: GitCompare, to: '/comparison' },
  ];

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-slate-900">Dashboard</h1>
          <p className="text-xs text-slate-500 mt-0.5">Where your latest payroll audit stands.</p>
        </div>
        <div className="flex items-center gap-2">
          {quickActions.map(({ label, icon: Icon, to }) => (
            <Link key={to} to={to} className="btn btn-secondary text-xs inline-flex items-center gap-1.5">
              <Icon className="h-3.5 w-3.5" /> {label}
            </Link>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="card p-10 text-center text-sm text-slate-500">Loading…</div>
      ) : !summary?.has_data ? (
        <GettingStarted fileCount={files.length} />
      ) : (
        <>
          {/* Latest audit and review progress */}
          <div className="card p-5 space-y-4">
            <div className="flex flex-wrap items-start gap-4">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-widest text-slate-400">Latest audit</p>
                <div className="mt-1 flex items-center gap-2 text-base font-semibold text-slate-900 min-w-0">
                  <span className="truncate">{run.file1_label}</span>
                  <ArrowLeftRight className="h-4 w-4 text-slate-300 shrink-0" />
                  <span className="truncate">{run.file2_label}</span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {formatWhen(run.created_at)}
                  {run.tolerance != null && ` · tolerance ${run.tolerance}`}
                </p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportReport}
                  disabled={exportingReport}
                  className="btn btn-secondary text-xs inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  <FileDown className="h-3.5 w-3.5" /> {exportingReport ? 'Exporting…' : 'Export report'}
                </button>
                <Link to="/comparison" className="btn btn-primary text-xs inline-flex items-center gap-1.5">
                  {review.open > 0 ? 'Continue review' : 'Open review'} <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <p className="text-sm text-slate-800">
                  <span className="font-semibold tabular-nums">{review.reviewed_pct ?? 0}%</span> reviewed
                  <span className="text-slate-500"> · {formatNumber(review.open)} of {formatNumber(review.total)} differences still open</span>
                </p>
              </div>
              <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                {REVIEW_SEGMENTS.map(seg => {
                  const value = review[seg.key] || 0;
                  if (!value || !review.total) return null;
                  return <div key={seg.key} className={seg.bar} style={{ width: `${(100 * value) / review.total}%` }} title={`${seg.label}: ${formatNumber(value)}`} />;
                })}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                {REVIEW_SEGMENTS.map(seg => (
                  <span key={seg.key} className="inline-flex items-center gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${seg.dot}`} /> {seg.label} <span className="tabular-nums text-slate-700">{formatNumber(review[seg.key])}</span>
                  </span>
                ))}
              </div>
            </div>

            {reportExport?.files && Object.keys(reportExport.files).length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2">
                <span className="text-xs font-medium text-emerald-900 mr-1">Report files ready:</span>
                {Object.entries(reportExport.files).map(([name, meta]) => (
                  <button key={name} onClick={() => window.open(downloadCsv(meta.file_id), '_blank')} className="btn btn-secondary text-xs">
                    {name} ({formatNumber(meta.records)})
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* People */}
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
            <StatTile
              label="Employees matched"
              value={formatNumber(people.matched)}
              detail={`of ${formatNumber(people.total_file1)} and ${formatNumber(people.total_file2)} rows`}
              accent="bg-blue-500"
            />
            <StatTile
              label="Employees with differences"
              value={formatNumber(people.with_differences)}
              detail={people.matched ? `${Math.round((100 * people.with_differences) / people.matched)}% of matched employees` : null}
              accent="bg-amber-500"
            />
            <StatTile label={`Only in ${run.file1_label}`} value={formatNumber(people.only_in_file1)} detail={`Not found in ${run.file2_label}`} accent="bg-orange-500" />
            <StatTile label={`Only in ${run.file2_label}`} value={formatNumber(people.only_in_file2)} detail={`Not found in ${run.file1_label}`} accent="bg-violet-500" />
          </div>

          {/* Where the differences are + largest differences */}
          <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
            <Card
              className="xl:col-span-3"
              title="Where the differences are"
              subtitle={summary.total_amount ? `${formatMoney(summary.total_amount)} in total money differences` : 'By area of the payroll'}
            >
              {groups.length === 0 ? (
                <p className="text-sm text-slate-500">No differences found. The two files agree.</p>
              ) : (
                <div className="space-y-3.5">
                  {groups.map(group => {
                    const width = group.amount ? (100 * group.amount) / maxGroupAmount : (100 * group.count) / maxGroupCount;
                    return (
                      <div key={group.key} className="space-y-1.5">
                        <div className="flex items-baseline justify-between gap-3 text-xs">
                          <span className="font-medium text-slate-800">{group.label}</span>
                          <span className="text-slate-500 tabular-nums">
                            {formatNumber(group.count)} difference{group.count === 1 ? '' : 's'} · {formatNumber(group.employees)} employee{group.employees === 1 ? '' : 's'}
                            {group.amount > 0 && <span className="ml-2 font-mono text-slate-800">{formatMoney(group.amount)}</span>}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-100">
                          <div className={`h-1.5 rounded-full ${GROUP_COLOR[group.key] || 'bg-slate-400'} ${group.amount ? '' : 'opacity-50'}`} style={{ width: `${Math.max(2, width)}%` }} />
                        </div>
                        {group.open < group.count && (
                          <p className="text-[11px] text-slate-400">{formatNumber(group.count - group.open)} reviewed, {formatNumber(group.open)} open</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>

            <Card className="xl:col-span-2" title="Largest money differences" subtitle="Biggest single amounts first.">
              {(summary.top_differences || []).length === 0 ? (
                <p className="text-sm text-slate-500">No money differences.</p>
              ) : (
                <ul className="divide-y divide-slate-100 -my-2">
                  {summary.top_differences.map(item => (
                    <li key={item.issue_id} className="py-2 flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-medium text-slate-900 truncate">{item.employee_name || item.employee_id || '—'}</p>
                        <p className="text-[11px] text-slate-500 truncate">
                          <span className="font-mono">{item.employee_id}</span> · {item.field}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className={`text-xs font-mono font-semibold tabular-nums ${item.difference > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {item.difference > 0 ? '+' : ''}{formatMoney(item.difference)}
                        </p>
                        {item.status !== 'open' && <p className="text-[10px] capitalize text-slate-400">{item.status}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}

      {/* Recent audits + files */}
      {!loading && (
        <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
          {summary?.has_data && (
            <Card className="xl:col-span-3" title="Recent audits">
              <div className="overflow-x-auto -mx-5">
                <table className="w-full text-xs">
                  <thead className="text-[11px] uppercase tracking-wide text-slate-500 border-b border-slate-100">
                    <tr>
                      <th className="px-5 py-2 text-left font-medium">Files</th>
                      <th className="px-3 py-2 text-left font-medium">When</th>
                      <th className="px-3 py-2 text-right font-medium">Matched</th>
                      <th className="px-3 py-2 text-right font-medium">Differences</th>
                      <th className="px-5 py-2 text-right font-medium">Open</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {summary.recent_runs.map(item => (
                      <tr key={item.id} className={item.is_latest ? 'bg-blue-50/40' : ''}>
                        <td className="px-5 py-2">
                          <div className="flex items-center gap-1.5 min-w-0 text-slate-800">
                            <span className="truncate max-w-[12rem]" title={item.file1_label}>{item.file1_label}</span>
                            <ArrowLeftRight className="h-3 w-3 text-slate-300 shrink-0" />
                            <span className="truncate max-w-[12rem]" title={item.file2_label}>{item.file2_label}</span>
                            {item.is_latest && <span className="ml-1 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">Shown above</span>}
                            {item.name_followup && (
                              <span className="ml-1 rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700" title="Covers only employees linked by name after the ID audit">
                                Name matching
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{formatWhen(item.created_at)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-700">{formatNumber(item.matched)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-700">{formatNumber(item.field_differences)}</td>
                        <td className="px-5 py-2 text-right tabular-nums">
                          {item.open > 0 ? <span className="font-medium text-amber-700">{formatNumber(item.open)}</span> : <span className="text-emerald-700">Done</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          <Card
            className={summary?.has_data ? 'xl:col-span-2' : 'xl:col-span-5'}
            title="Files"
            subtitle={files.length ? `${formatNumber(files.length)} uploaded` : null}
            action={files.length > 0 && <Link to="/upload" className="text-xs font-medium text-blue-600 hover:text-blue-800">Manage</Link>}
          >
            {files.length === 0 ? (
              <div className="py-6 text-center">
                <FileSpreadsheet className="h-8 w-8 text-slate-300 mx-auto" />
                <p className="mt-2 text-sm text-slate-500">No files uploaded yet</p>
                <Link to="/upload" className="mt-3 btn btn-primary text-xs inline-flex items-center gap-1.5">
                  <Upload className="h-3.5 w-3.5" /> Upload a file
                </Link>
              </div>
            ) : (
              <ul className="divide-y divide-slate-100 -my-2">
                {recentFiles.map(file => (
                  <li key={file.id} className="py-2.5 flex items-center gap-3">
                    <div className="rounded-md bg-blue-50 p-1.5"><FileSpreadsheet className="h-4 w-4 text-blue-600" /></div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-slate-900 truncate" title={file.filename}>{file.filename}</p>
                      <p className="text-[11px] text-slate-500">
                        {formatNumber(file.row_count)} rows · {formatSize(file.size)}
                        {file.uploaded_at && ` · ${formatWhen(file.uploaded_at, false)}`}
                      </p>
                    </div>
                    <Link to={`/cleaning/${file.id}`} className="p-1.5 rounded text-slate-400 hover:text-blue-600 hover:bg-blue-50" title="View & clean">
                      <Eye className="h-3.5 w-3.5" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}

      {summary?.has_data && people.matched === 0 && (
        <p className="text-xs text-slate-400 flex items-center gap-1.5"><Users className="h-3.5 w-3.5" /> No employees matched in the latest audit; check the ID columns on the Compare page.</p>
      )}
    </div>
  );
}
