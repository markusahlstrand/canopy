import type { ReactNode } from 'react';
import { Sun, Inbox, CalendarDays, ListChecks, Files, Brain, BookUser, Workflow, Settings, ArrowLeft, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import './elements/app-shell';
import { Loading, SectionLoading } from './loading';
import { apple, SearchButton } from './palette/search-button';
import { shortcutOf } from './palette/shortcut';
import { ActivityButton, type Summary } from './activity/button';
import './activity/style.css';
import { useSidebar } from './sidebar-state';
import { navigate, useLocation } from './route';

/** The sections in the sidebar, in order: the daily ones, then what is set up once. Settings is in the account menu too. */
const links = [
  ['my-day', 'My Day', Sun],
  ['inbox', 'Inbox', Inbox],
  ['calendar', 'Calendar', CalendarDays],
  ['tasks', 'Tasks', ListChecks],
  ['documents', 'Documents', Files],
  ['memory', 'Memory', Brain],
  ['contacts', 'Contacts', BookUser],
  ['flows', 'Flows', Workflow],
  ['settings', 'Settings', Settings],
] as const;
/** Every section's title by its place in the address. */
export const titles = new Map<string, string>(links.map(([path, label]) => [path, label] as const));
const filters = ['All', 'Personal', 'Work'];

type Props = {
  page: string;
  /** Where a section was left, so its link goes back there. */
  left?: (section: string) => string | undefined;
  filter?: string;
  /** Absent until there is something to filter and search. */
  onFilter?: (filter: string) => void;
  onSearch?: () => void;
  sort?: ReactNode;
  /** How many spaces need a new sign-in, shown beside Settings. */
  attention?: number;
  account: ReactNode;
  /** The sidebar as a rail of icons, from 941px. */
  collapsed?: boolean;
  onCollapse?: () => void;
  /** Absent until there is something to say about it. */
  activity?: Summary & { onOpen: () => void };
  children: ReactNode;
};
const collapseKeys = shortcutOf(apple, 'B');
/** The sidebar and top bar around the page, the same while Canopy opens as once it has. */
export function Frame({ page, left, filter = 'All', onFilter, onSearch, sort, attention = 0, account, collapsed = false, onCollapse, activity, children }: Props) {
  const brand = (
    <>
      <img src="/favicon.svg" width="32" height="32" alt="" />
      <span className="word">Canopy</span>
    </>
  );
  const Collapse = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <canopy-app-shell collapsed={collapsed || undefined}>
      <a
        slot="brand"
        className="brand"
        href="/v2"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          navigate('/v2');
        }}
      >
        {brand}
      </a>
      <span slot="topbar" className="brand compact">
        {brand}
      </span>
      <div slot="topbar-end" className="topbar-actions">
        <SearchButton compact onOpen={onSearch} />
        {activity && <ActivityButton compact summary={activity} onOpen={activity.onOpen} />}
      </div>
      <SearchButton slot="scope" onOpen={onSearch} />
      <div slot="scope" className="scopebar" role="group" aria-label="Show spaces">
        {filters.map((f) => (
          <button
            type="button"
            key={f}
            data-closes-menu
            aria-pressed={filter === f ? 'true' : 'false'}
            disabled={!onFilter}
            onClick={() => onFilter?.(f)}
          >
            {f}
          </button>
        ))}
      </div>
      <div slot="navigation" className="links">
        {links.map(([path, label, Icon]) => (
          <a
            key={path}
            className={path === 'settings' ? 'apart' : undefined}
            title={label}
            href={left?.(path) ?? (path === 'my-day' ? '/v2' : '/v2/' + path)}
            aria-current={page === path ? 'page' : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              navigate(e.currentTarget.href);
            }}
          >
            <Icon size={19} aria-hidden />
            <span className="label">{label}</span>
            {path === 'settings' && attention > 0 && (
              <span className="attention" title="Needs a new sign-in">
                <span className="wa-visually-hidden">
                  , {attention} {attention === 1 ? 'needs' : 'need'} a new sign-in
                </span>
              </span>
            )}
          </a>
        ))}
      </div>
      <div slot="footer" className="sidebar-footer">
        {activity && <ActivityButton summary={activity} onOpen={activity.onOpen} />}
        {sort}
        {onCollapse && (
          <button
            type="button"
            className="quiet collapse-toggle"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-pressed={collapsed}
            aria-keyshortcuts={collapseKeys.aria}
            title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (${collapseKeys.label})`}
            onClick={onCollapse}
          >
            <Collapse size={16} aria-hidden />
            <span className="label">Collapse sidebar</span>
            <kbd aria-hidden>{collapseKeys.label}</kbd>
          </button>
        )}
        <a className="quiet" href="/" title="Back to v1">
          <ArrowLeft size={16} aria-hidden />
          <span className="label">Back to v1</span>
        </a>
        <div className="account">{account}</div>
      </div>
      {children}
    </canopy-app-shell>
  );
}

/** A section's title and the place for its main action. My Day has a masthead instead. */
export function PageHead({ page }: { page: string }) {
  const { query } = useLocation();
  // A folder in Documents has a header of its own, where its breadcrumb is the heading.
  if (page === 'documents' && query.has('space') && !query.has('file')) return null;
  return page === 'my-day' ? null : (
    <header className="page-head wrap">
      <h1>{titles.get(page) ?? 'Page unavailable'}</h1>
      <div id="page-actions" className="page-actions" />
    </header>
  );
}

/** Canopy while it finds out who is signed in: the same frame, with the section's shape in it. */
export function Opening() {
  const { section } = useLocation();
  const { collapsed, toggle } = useSidebar();
  return (
    <Frame
      page={section}
      collapsed={collapsed}
      onCollapse={toggle}
      sort={<span className="quiet" />}
      account={
        <div className="account-opening">
          <Loading as="text">Opening Canopy</Loading>
        </div>
      }
    >
      <div className="page" id="page" tabIndex={-1}>
        <PageHead page={section} />
        {titles.has(section) && (
          <div className={section === 'my-day' ? undefined : 'wrap'}>
            <SectionLoading section={section} />
          </div>
        )}
      </div>
    </Frame>
  );
}
