import { createRoot } from 'react-dom/client';
import { useEffect, useState, useSyncExternalStore, useMemo, useRef, lazy, Suspense, type ComponentType } from 'react';
import type {} from '@substrat-run/elements/jsx';
import '@substrat-run/elements/controls';
import '@substrat-run/elements/user-menu';
import '@substrat-run/elements/themes/base.css';
import './canopy-theme.css';
import './themes';
import './theme.css';
import { today } from '../schedule-dates';
import { listSites, whoami, LOGIN_URL, LOGOUT_URL } from '../api';
import { Active, AllSpaces, Space, type SectionProps } from './data';
import { followMoved, navigate, readLocation, useLocation, RouteContext } from './route';
import { Frame, Opening, PageHead, titles } from './frame';
import { handOver, SectionLoading } from './loading';
import { Unavailable } from './ui';
import { PageGuard } from './page-guard';
import { fetched } from '../updated';
import { accountSession } from '../account-session';
import { clearMirror, onMirrorLogout } from '../scope-mirror';
import { bindTree, clearTree, openTree, savedShell, type Shell } from '../tree-store';
import { SortSpaces, SpaceGroups, useGroups } from './space-groups';
import { useLeaveWarning } from './unsaved';
import { Palette, usePalette } from './palette';
import { DocPanelProvider } from './document-panel/context';
import { FileDrafts } from './documents/drafts';
import { Notices } from './documents/notices';
import { UndoDeletes } from './documents/undo';
import { PanelLayout } from './document-panel/layout';
import { withTarget } from './document-panel/address';
import { AppearanceContext, applyAppearance, readAppearance, useAppearance } from './appearance';
// The code of each section, fetched when it is first opened.
const sections = {
  'my-day': () => import('./my-day'),
  inbox: () => import('./inbox'),
  calendar: () => import('./calendar'),
  tasks: () => import('./tasks'),
  documents: () => import('./documents'),
  memory: () => import('./memory'),
  connections: () => import('./connections'),
  settings: () => import('./settings'),
};
const routes = Object.entries(sections).map(([path, load]) => [path, lazy<ComponentType<SectionProps>>(fetched(load))] as const);
/** Sections whose code is here. Drawn through `lazy`, one would show its waiting state first, and React keeps that up for 300 ms. */
const here = new Map<string, ComponentType<SectionProps>>();
function Loaded({ section, Waiting, ...props }: SectionProps & { section: string; Waiting: ComponentType<SectionProps> }) {
  // Chosen once: another component in its place would start the section over.
  const [Section] = useState<ComponentType<SectionProps>>(() => here.get(section) ?? Waiting);
  return <Section {...props} />;
}
// What people look for when they mean Connections.
const ALSO: Record<string, string[]> = {
  connections: ['Connect', 'Data sources', 'GitHub', 'Slack', 'a3doc', 'Qonto', 'S3', 'Synology', 'NAS'],
};
const places = Array.from(titles, ([path, label]) => ({ path, label, also: ALSO[path] }));
type Login = Awaited<ReturnType<typeof whoami>>;

/** Settled once the server has said who is signed in. Until then nothing new is kept in this browser. */
let verify: () => void;
const verified = new Promise<void>((resolve) => (verify = resolve));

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
          return verified.then(() => bindTree(space.site.slug, me.principal)).then(space.follow);
        },
      ).catch(() => {});
    }
    const refresh = () => setDay(today());
    // What others changed while nobody looked.
    const seen = () => {
      if (document.visibilityState === 'visible') spaces.forEach((space) => void space.follow());
    };
    document.addEventListener('visibilitychange', seen);
    const timer = setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    const off = onMirrorLogout(() => {
      if (!signingOut.current) location.replace('/');
    });
    return () => {
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', seen);
      document.removeEventListener('visibilitychange', refresh);
      spaces.forEach((s) => s.close());
    };
  }, [spaces]);
  const unsaved = spaces.some((s) => s.unsaved);
  useLeaveWarning(unsaved);
  const groups = useGroups();
  const visible = spaces.filter((s) => filter === 'All' || groups.groupOf(s) === filter);
  const session = accountSession({ principal: login.principal ?? undefined, user: login.user ?? {} })!;
  return (
    <AppearanceContext.Provider value={appearance}>
    <AllSpaces.Provider value={spaces}>
    <Frame
      page={page}
      // A section is returned to as it was, but without a document open beside it.
      left={(section) => {
        const href = visited.get(section)?.href;
        return href && withTarget(href, null);
      }}
      filter={filter}
      onFilter={setFilter}
      onSearch={() => palette.setOpen(true)}
      attention={visible.filter((s) => s.needsSignIn).length}
      sort={<SortSpaces spaces={spaces} groupsForViewer={groups} open={sorting} onToggle={() => setSorting(!sorting)} />}
      account={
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
      }
    >
      {/* One set of unsaved text for the file page and the panel beside any section. */}
      <FileDrafts>
      <DocPanelProvider spaces={spaces}>
      <Notices>
      <UndoDeletes>
      <PanelLayout>
      <div className="page" id="page" tabIndex={-1}>
        <PageHead page={page} />
        {(sorting || unsaved || !titles.has(page)) && (
          <div className="wrap notices">
            {sorting && <SpaceGroups spaces={spaces} groupsForViewer={groups} />}
            {unsaved && (
              <p className="muted" role="status">
                Leaving now will lose unsaved changes.
              </p>
            )}
            {!titles.has(page) && <Unavailable />}
          </div>
        )}
        {routes.map(([name, Section]) => {
          const saved = visited.get(name);
          if (!saved) return null;
          return (
            <div key={name} className={name === 'my-day' ? name : name + ' wrap'} hidden={page !== name}>
              <Active.Provider value={page === name}>
                <RouteContext.Provider value={saved}>
                  <PageGuard active={page === name} resetKey={saved.href} waiting={<SectionLoading section={name} />}>
                    <Suspense fallback={<SectionLoading section={name} />}>
                      <Loaded section={name} Waiting={Section} visible={visible} filter={filter} current={spaces.find((s) => s.site.current)} day={day} name={session.display} email={session.email ?? undefined} />
                    </Suspense>
                  </PageGuard>
                </RouteContext.Provider>
              </Active.Provider>
            </div>
          );
        })}
      </div>
      </PanelLayout>
      </UndoDeletes>
      </Notices>
      </DocPanelProvider>
      </FileDrafts>
    </Frame>
    <Palette
      open={palette.open}
      onClose={() => palette.setOpen(false)}
      spaces={spaces}
      pages={places}
      day={day}
      // Search covers every space, so a result may be in one the sidebar has filtered away.
      onOpen={(slug) => slug && !visible.some((s) => s.site.slug === slug) && setFilter('All')}
    />
    </AllSpaces.Provider>
    </AppearanceContext.Provider>
  );
}
document.documentElement.classList.add('canopy');
followMoved();
// Listens before the page does, so the page never sees the old address.
addEventListener('popstate', followMoved);
// The last appearance chosen in this browser, until sign-in says whose it is.
applyAppearance(readAppearance());
// The page comes with a still copy of the frame. If its skeleton has faded in, ours takes over at once.
const still = document.querySelector('#root .boot-bones');
if (still && getComputedStyle(still).opacity !== '0') handOver();
const root = createRoot(document.getElementById('root')!);
root.render(<Opening />);
// The section is wanted whoever signs in, so its code need not wait for that.
const { section } = readLocation();
const code = titles.has(section)
  ? sections[section as keyof typeof sections]().then((module) => void here.set(section, module.default), () => {})
  : undefined;
const draw = (shell: Shell) => {
  const spaces = shell.sites.map((site) => new Space(site));
  // Around the frame as well, so a failure outside a section still leaves words and a button.
  root.render(
    // Another person, or other spaces, start from nothing.
    <PageGuard key={JSON.stringify(shell)} frame={(message) => <main className="stopped">{message}</main>}>
      <App login={shell.me} spaces={spaces} />
    </PageGuard>,
  );
};
let answered = false;
let drawn: string | undefined;
// What this browser last saw, at once. The server's answer replaces it unless it says the same.
void Promise.all([savedShell(), code])
  .then(([shell]) => {
    if (!shell || answered) return;
    drawn = JSON.stringify(shell);
    draw(shell);
  })
  .catch(() => {});
whoami(null)
  .then(async (me) => {
    const shell = { me, sites: await listSites() };
    answered = true;
    // Before a new frame is drawn: another login's copy must be gone by then.
    await openTree(me.user?.email ?? me.principal ?? '', shell).catch(() => clearTree().catch(() => {}));
    if (drawn !== JSON.stringify(shell)) draw(shell);
    verify();
  })
  .catch((error) => {
    answered = true;
    if (error.status === 401) void clearTree().catch(() => {});
    // Not reached, rather than refused: what was drawn stays, and its reads say they could not refresh.
    else if (drawn && !error.status) return;
    root.render(
      <main className="stopped">
        <img src="/favicon.svg" width="48" height="48" alt="" />
        {error.status === 401 ? (
          <wa-button variant="brand" href={LOGIN_URL}>
            Sign in to Canopy
          </wa-button>
        ) : (
          <p role="alert">
            Could not open Canopy. <a href="">Retry</a>
          </p>
        )}
      </main>,
    );
  });
