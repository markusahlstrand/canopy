import type { ReactNode } from 'react';
import { Sun, Inbox, Newspaper, CalendarDays, ListChecks, Files, Brain, BookUser, Workflow, PanelLeftClose, PanelLeftOpen, Plus } from 'lucide-react';
import './elements/app-shell';
import { Loading, SectionLoading } from './loading';
import { apple, SearchButton } from './palette/search-button';
import { shortcutOf } from './palette/shortcut';
import { ActivityButton, type Summary } from './activity/button';
import './activity/style.css';
import { useSidebar, useWide } from './sidebar-state';
import { slotRef } from './slots';
import { navigate, useLocation } from './route';

/** The sections in the sidebar, in order: the daily ones, then what is looked up or set up. Settings is in the account menu. */
const links = [
  ['my-day', 'My Day', Sun],
  ['inbox', 'Inbox', Inbox],
  ['feeds', 'Feeds', Newspaper],
  ['calendar', 'Calendar', CalendarDays],
  ['tasks', 'Tasks', ListChecks],
  ['documents', 'Documents', Files],
  ['contacts', 'Contacts', BookUser],
  ['memory', 'Memory', Brain],
  ['flows', 'Flows', Workflow],
] as const;
/** The ones a thumb reaches without the drawer. */
const tabs = links.filter(([path]) => ['my-day', 'calendar', 'tasks', 'documents', 'memory'].includes(path));
/** Every section's title by its place in the address. */
export const titles = new Map<string, string>([...links.map(([path, label]) => [path, label] as const), ['settings', 'Settings']]);

/** Follows a link inside the app. One with a modifier is left to the browser. */
export function follow(e: React.MouseEvent<HTMLAnchorElement>) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(e.currentTarget.href);
}

type Props = {
  page: string;
  /** Where a section was left, so its link goes back there. */
  left?: (section: string) => string | undefined;
  /** Absent until there is something to search. */
  onSearch?: () => void;
  /** The button in the sidebar, and the one above the tabs. */
  add?: ReactNode;
  spaces?: ReactNode;
  account: ReactNode;
  /** The sidebar as a rail of icons, from 941px. */
  collapsed?: boolean;
  onCollapse?: () => void;
  /** Absent until there is something to say about it. */
  activity?: Summary & { onOpen: () => void };
  children: ReactNode;
};
const collapseKeys = shortcutOf(apple, 'B');
/** The sidebar, the top bar and the tabs around the page, the same while Canopy opens as once it has. */
export function Frame({ page, left, onSearch, add, spaces, account, collapsed = false, onCollapse, activity, children }: Props) {
  const wide = useWide();
  const { query } = useLocation();
  const brand = (
    <>
      <img src="/favicon.svg" width="32" height="32" alt="" />
      <span className="word">Canopy</span>
    </>
  );
  const Collapse = collapsed ? PanelLeftOpen : PanelLeftClose;
  const goes = (path: string) => ({
    href: left?.(path) ?? (path === 'my-day' ? '/' : '/' + path),
    'aria-current': page === path ? ('page' as const) : undefined,
    onClick: follow,
  });
  return (
    <canopy-app-shell collapsed={collapsed || undefined}>
      <a slot="brand" className="brand" href="/" onClick={follow}>
        {brand}
      </a>
      {add}
      <div slot="navigation" className="links">
        {links.map(([path, label, Icon]) => (
          <a key={path} title={label} {...goes(path)}>
            <Icon size={19} aria-hidden />
            <span className="label">{label}</span>
          </a>
        ))}
      </div>
      {spaces}
      <div slot="footer" className="sidebar-footer">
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
            <span className="label">Collapse</span>
            <kbd aria-hidden>{collapseKeys.label}</kbd>
          </button>
        )}
      </div>
      <span slot="topbar" className="brand compact">
        {brand}
      </span>
      {wide && (
        <div slot="heading" className="bar-heading" ref={slotRef('page-heading')}>
          {headed(page, query) && <h1>{titles.get(page) ?? 'Page unavailable'}</h1>}
        </div>
      )}
      <SearchButton slot="search" onOpen={onSearch} />
      {wide && <div slot="topbar-end" className="bar-actions" ref={slotRef('page-actions')} />}
      <SearchButton slot="topbar-end" compact onOpen={onSearch} />
      {activity && (
        <span slot="topbar-end">
          <ActivityButton summary={activity} onOpen={activity.onOpen} />
        </span>
      )}
      <div slot="topbar-end" className="account">
        {account}
      </div>
      <nav slot="tabs" className="tab-links" aria-label="Daily sections">
        {tabs.map(([path, label, Icon]) => (
          <a key={path} {...goes(path)}>
            <span className="glyph">
              <Icon size={21} aria-hidden />
            </span>
            {label}
          </a>
        ))}
      </nav>
      {children}
    </canopy-app-shell>
  );
}

/** Whether the section's title is the heading. My Day has a masthead, and in Documents a folder's or a document's own name is. */
const headed = (page: string, query: URLSearchParams) => page !== 'my-day' && !(page === 'documents' && query.has('space'));

/** Below 941px: the section's title above the page, with the place for its main action. Wider, the top bar has both. */
export function PageHead({ page }: { page: string }) {
  const { query } = useLocation();
  const wide = useWide();
  if (wide || !headed(page, query)) return null;
  return (
    <header className="page-head wrap">
      <h1>{titles.get(page) ?? 'Page unavailable'}</h1>
      <div className="page-actions" ref={slotRef('page-actions')} />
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
      // As large as what comes in their places, so the links and the search do not move when it does.
      add={
        <div slot="new" className="new-button" inert>
          <wa-button variant="brand" disabled>
            <Plus size={18} aria-hidden />
            <span className="label">New</span>
          </wa-button>
        </div>
      }
      account={
        <span className="account-coming">
          <span className="wa-visually-hidden">
            <Loading as="text">Opening Canopy</Loading>
          </span>
        </span>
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
