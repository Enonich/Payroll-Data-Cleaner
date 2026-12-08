import { Link, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Upload,
  Sparkles,
  GitCompare,
  Download,
  FileSpreadsheet
} from 'lucide-react';

const navItems = [
  { path: '/', label: 'Dashboard', icon: LayoutDashboard },
  { path: '/upload', label: 'Upload', icon: Upload },
  { path: '/cleaning', label: 'Cleaning', icon: Sparkles },
  { path: '/comparison', label: 'Compare', icon: GitCompare },
  { path: '/export', label: 'Export', icon: Download },
];

// Height of the top navigation bar. Pages with sticky toolbars offset by it via
// the --app-header-height CSS variable set on the layout root.
const HEADER_HEIGHT = '3rem';

function isActivePath(pathname, path) {
  return pathname === path || (path !== '/' && pathname.startsWith(path));
}

export default function Layout({ children }) {
  const location = useLocation();

  // overflow-x-clip, not -hidden: "hidden" makes the root a scroll container, which breaks
  // the sticky header and the sticky toolbars on the Cleaning page.
  return (
    <div
      className="min-h-screen overflow-x-clip"
      style={{ backgroundColor: '#fdfbf7', '--app-header-height': HEADER_HEIGHT }}
    >
      {/* Top navigation bar: app name, then the sections in workflow order */}
      <header
        className="sticky top-0 z-40 backdrop-blur-md"
        style={{ backgroundColor: 'rgba(255,255,255,0.85)', borderBottom: '1px solid var(--color-border)' }}
      >
        <div className="flex items-center gap-6 px-5" style={{ height: HEADER_HEIGHT }}>
          <Link to="/" className="flex items-center gap-2 shrink-0">
            <FileSpreadsheet className="h-4 w-4" style={{ color: 'var(--color-accent)' }} />
            <span className="text-sm font-semibold" style={{ color: 'var(--color-text-primary)', letterSpacing: '-0.02em' }}>
              Payroll Cleaner
            </span>
          </Link>

          <nav aria-label="Main" className="flex items-center gap-1 min-w-0 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = isActivePath(location.pathname, item.path);

              return (
                <Link
                  key={item.path}
                  to={item.path}
                  title={item.label}
                  aria-current={isActive ? 'page' : undefined}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg whitespace-nowrap transition-colors hover:bg-black/[0.04]"
                  style={isActive
                    ? { backgroundColor: 'rgb(0 113 227 / 0.08)', color: 'var(--color-accent)', fontWeight: 500 }
                    : { color: 'var(--color-text-secondary)' }
                  }
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden sm:inline text-sm">{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>
      </header>

      <main className="min-w-0 max-w-full p-5">
        {children}
      </main>
    </div>
  );
}
