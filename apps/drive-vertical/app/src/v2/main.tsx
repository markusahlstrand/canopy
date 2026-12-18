import { createRoot } from 'react-dom/client';
import { useEffect, useState, useSyncExternalStore, useMemo, useRef, lazy, Suspense } from 'react';
import { Sun, Inbox, CalendarDays, ListChecks, Files, Brain, ArrowLeft, Settings as SettingsIcon } from 'lucide-react';
import type {} from '@substrat-run/elements/jsx';
import '@substrat-run/elements/controls';
import '@substrat-run/elements/user-menu';
import '@substrat-run/elements/themes/base.css';
import './elements/app-shell';
import './canopy-theme.css';
import './themes';
import './theme.css';
import { today } from '../schedule-dates';
import { listSites, whoami, LOGIN_URL, LOGOUT_URL } from '../api';
import { Active, Space } from './data';
import { navigate, useLocation, RouteContext } from './route';
import { Loading, Unavailable } from './ui';
import { accountSession } from '../account-session';
import { clearMirror, onMirrorLogout } from '../scope-mirror';
import { SortSpaces, SpaceGroups, useGroups } from './space-groups';
import { useLeaveWarning } from './unsaved';
import { Palette, SearchButton, usePalette } from './palette';
import { AppearanceContext, applyAppearance, readAppearance, useAppearance } from './appearance';
const pages = [
  ['my-day', 'My Day', Sun, lazy(() => import('./my-day'))],
  ['inbox', 'Inbox', Inbox, lazy(() => import('./inbox'))],
  ['calendar', 'Calendar', CalendarDays, lazy(() => import('./calendar'))],
  ['tasks', 'Tasks', ListChecks, lazy(() => import('./tasks'))],
  ['documents', 'Documents', Files, lazy(() => import('./documents'))],
  ['memory', 'Memory', Brain, lazy(() => import('./memory'))],
] as const;
// Reached from the account menu rather than the sidebar.
const routes = [...pages, ['settings', 'Settings', SettingsIcon, lazy(() => import('./settings'))]] as const;
const places = routes.map(([path, label]) => ({ path, label }));
const filters = ['All', 'Personal', 'Work'];
type Login = Awaited<ReturnType<typeof whoami>>;

function App({ login, spaces }: { login: Login; spaces: Space[] }) {
  const signingOut = useRef(false);
  const route = useLocation();
  const page = route.section;
  // Retain a mounted draft and the last subroute for every visited section.
  const [visited, setVisited] = useState(() => new Map([[page, route]]));
  if (visited.get(page)?.href !== route.href) setVisited(new Map(visited).set(page, route));
  const [day, setDay] = useState(today);
  const [filter, setFilter] = useState('All');
  const palette = usePalette();
  const [sorting, setSorting] = useState(false);
  const appearance = useAppearance(login.principal ?? null);
  const watch = useMemo(
    () => (notify: () => void) => {
      const off = spaces.map((s) => s.subscribe(notify));
      return () => off.forEach((f) => f());
    },
    [spaces],
  );
  useSyncExternalStore(watch, () => spaces.map((s) => s.revision()).join(','));
  useEffect(() => {
    for (const space of spaces) {
      // "current" follows the v1 site selection, while login uses the hostname default.
      void whoami(space.site.slug).then(
        (me) => {
          space.viewer = me.principal ?? undefined;
          space.emit();
        },
        () => {},
      );
    }
    const refresh = () => setDay(today());
    const timer = setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    const off = onMirrorLogout(() => {
      if (!signingOut.current) location.replace('/');
    });
    return () => {
      off();
      clearInterval(timer);

      document.removeEventListener('visibilitychange', refresh);
      spaces.forEach((s) => s.close());
    };
  }, [spaces]);
  const unsaved = spaces.some((s) => s.unsaved);
  useLeaveWarning(unsaved);
  const groups = useGroups();
  const visible = spaces.filter((s) => filter === 'All' || groups.groupOf(s) === filter);
  const session = accountSession({ principal: login.principal ?? undefined, user: login.user ?? {} })!;
  const heading = routes.find(([path]) => path === page)?.[1];
  const brand = (
    <>
      <img src="/favicon.svg" width="32" height="32" alt="" />
      Canopy
    </>
  );
  return (
    <AppearanceContext.Provider value={appearance}>
    <canopy-app-shell>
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
      <SearchButton slot="topbar-end" compact onOpen={() => palette.setOpen(true)} />
      <SearchButton slot="scope" onOpen={() => palette.setOpen(true)} />
      <div slot="scope" className="scopebar" role="group" aria-label="Show spaces">
        {filters.map((f) => (
          <button
            type="button"
            key={f}
            data-closes-menu
            aria-pressed={filter === f ? 'true' : 'false'}
            onClick={() => setFilter(f)}
          >
            {f}
          </button>
        ))}
      </div>
      <div slot="navigation" className="links">
        {pages.map(([path, label, Icon]) => (
          <a
            key={path}
            href={visited.get(path)?.href ?? (path === 'my-day' ? '/v2' : '/v2/' + path)}
            aria-current={page === path ? 'page' : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              navigate(e.currentTarget.href);
            }}
          >
            <Icon size={19} aria-hidden />
            {label}
          </a>
        ))}
      </div>
      <div slot="footer" className="sidebar-footer">
        <SortSpaces
          spaces={spaces}
          groupsForViewer={groups}
          open={sorting}
          onToggle={() => setSorting(!sorting)}
        />
        <a className="quiet" href="/">
          <ArrowLeft size={16} aria-hidden />
          Back to v1
        </a>
        <div className="account">
          <sub-user-menu
            session-url=""
            session={session}
            show="name"
            placement="top-start"
            hideSwitchUser
            ref={(el) => {
              if (!el) return;
              const logout = (e: Event) => {
                e.preventDefault();
                signingOut.current = true;
                void clearMirror()
                  .catch(() => {})
                  .finally(() => location.assign(LOGOUT_URL));
              };
              const select = (event: Event) => {
                const value = (event as CustomEvent).detail.item.value;
                if (value === 'dark') appearance.update({ mode: appearance.dark ? 'light' : 'dark' });
                if (value === 'settings') navigate('/v2/settings');
              };
              el.addEventListener('wa-select', select);
              el.addEventListener('sub-sign-out', logout);
              return () => {
                el.removeEventListener('wa-select', select);
                el.removeEventListener('sub-sign-out', logout);
              };
            }}
          >
            <div slot="header" className="editor">
              <strong>{session.display}</strong>
              {session.email && <small>{session.email}</small>}
              <small>No offline copy yet</small>
            </div>
            <wa-dropdown-item value="settings" data-closes-menu>
              Settings
            </wa-dropdown-item>
            <wa-dropdown-item type="checkbox" checked={appearance.dark} disabled={appearance.appearance.theme === 'night'} value="dark">
              Dark mode
            </wa-dropdown-item>
          </sub-user-menu>
        </div>
      </div>
      <div className="page" id="page" tabIndex={-1}>
        {page !== 'my-day' && (
          <header className="page-head wrap">
            <h1>{heading ?? 'Page unavailable'}</h1>
            <div id="page-actions" className="page-actions" />
          </header>
        )}
        {(sorting || unsaved || !heading) && (
          <div className="wrap notices">
            {sorting && <SpaceGroups spaces={spaces} groupsForViewer={groups} />}
            {unsaved && (
              <p className="muted" role="status">
                Leaving now will lose unsaved changes.
              </p>
            )}
            {!heading && <Unavailable />}
          </div>
        )}
        {routes.map(([name, , , Section]) => {
          const saved = visited.get(name);
          if (!saved) return null;
          return (
            <div key={name} className={name === 'my-day' ? name : name + ' wrap'} hidden={page !== name}>
              <Active.Provider value={page === name}>
                <RouteContext.Provider value={saved}>
                  <Suspense fallback={<Loading />}>
                    <Section visible={visible} day={day} name={session.display} email={session.email ?? undefined} />
                  </Suspense>
                </RouteContext.Provider>
              </Active.Provider>
            </div>
          );
        })}
      </div>
    </canopy-app-shell>
    <Palette
      open={palette.open}
      onClose={() => palette.setOpen(false)}
      spaces={spaces}
      pages={places}
      day={day}
      // Search covers every space, so a result may be in one the sidebar has filtered away.
      onOpen={(slug) => slug && !visible.some((s) => s.site.slug === slug) && setFilter('All')}
    />
    </AppearanceContext.Provider>
  );
}
document.documentElement.classList.add('canopy');
// The last appearance chosen in this browser, until sign-in says whose it is.
applyAppearance(readAppearance());
const root = createRoot(document.getElementById('root')!);
root.render(<p>Opening Canopy…</p>);
whoami(null)
  .then(async (login) => {
    const sites = await listSites();
    root.render(<App login={login} spaces={sites.map((site) => new Space(site))} />);
  })
  .catch((error) =>
    root.render(
      error.status === 401 ? (
        <a href={LOGIN_URL}>Sign in to Canopy</a>
      ) : (
        <p>
          Could not open Canopy. <a href="">Retry</a>
        </p>
      ),
    ),
  );
