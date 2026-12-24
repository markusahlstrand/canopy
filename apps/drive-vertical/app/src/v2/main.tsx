import { createRoot } from 'react-dom/client';
import { followHolds } from './menu/hold';
import { useEffect, useState, useSyncExternalStore, useMemo, useRef, lazy, Suspense, type ComponentType } from 'react';
import type {} from '@substrat-run/elements/jsx';
import '@substrat-run/elements/controls';
import '@substrat-run/elements/user-menu';
import '@substrat-run/elements/themes/base.css';
import './canopy-theme.css';
import './themes';
import './theme.css';
import { today } from '../schedule-dates';
import { V1 } from '../address';
import { arrive } from './arrive';
import { listSites, whoami, LOGIN_URL, LOGOUT_URL } from '../api';
import { Active, AllSpaces, askEarly, Space, SpaceList, type SectionProps } from './data';
import { announceRemoved, forgetSpace, onSpaceRemoved, readerOf } from '../forget-space';
import { followMoved, navigate, readLocation, useLocation, RouteContext } from './route';
import { Frame, Opening, PageHead, titles } from './frame';
import { handOver, SectionLoading } from './loading';
import { Unavailable } from './ui';
import { PageGuard } from './page-guard';
import { fetched } from '../updated';
import { accountSession } from '../account-session';
import { clearMirror, onMirrorLogout } from '../scope-mirror';
import { clearTree, lapse, openTree } from '../tree-store';
import { SpaceGroups, SpaceLinks, useGroups } from './space-groups';
import { NewButton, NewSheet } from './new';
import { useLeaveWarning } from './unsaved';
import { Palette, usePalette } from './palette';
import { DocPanelProvider } from './document-panel/context';
import { FileDrafts } from './documents/drafts';
import { Notices } from './documents/notices';
import { UndoDeletes } from './documents/undo';
import { DocumentChanges } from './documents/failures';
import { PanelLayout } from './document-panel/layout';
import { withTarget } from './document-panel/address';
import { useSidebar } from './sidebar-state';
import { useActivity } from './activity/model';
import { ActivityPanel } from './activity/panel';
import { AppearanceContext, applyAppearance, readAppearance, useAppearance, type Mode } from './appearance';
import { isDarkOnly } from './themes';
/** The account menu's choice of light or dark, in the order Settings has it. */
const modes: [Mode, string][] = [
  ['system', 'Match device'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];
// The code of each section, fetched when it is first opened.
const sections = {
  'my-day': () => import('./my-day'),
  inbox: () => import('./inbox'),
  calendar: () => import('./calendar'),
  tasks: () => import('./tasks'),
  documents: () => import('./documents'),
  memory: () => import('./memory'),
  contacts: () => import('./contacts'),
  flows: () => import('./flows'),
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
// The pages search can open, with what people look for when they mean one of them.
const places = [
  ...Array.from(titles, ([path, label]) => ({ path, label })),
  { path: 'settings/connections', label: 'Connections', also: ['Connect', 'Accounts', 'GitHub', 'Slack', 'Feeds', 'RSS'] },
  { path: 'settings/spaces', label: 'Spaces', also: ['Data sources', 'a3doc', 'Qonto', 'S3', 'Synology', 'NAS', 'Rename space', 'Delete space'] },
];
type Login = Awaited<ReturnType<typeof whoami>>;

/** This browser's copy of the folders, once it is this person's. Nothing waits for it, and nothing of it is shown before the space has answered. */
let copy: Promise<unknown> = Promise.resolve();

function App({ login, spaces: opened, said }: { login: Login; spaces: Space[]; /** How it went with the link they came by. */ said?: string }) {
  const [spaces, setSpaces] = useState(opened);
  const [heard, setHeard] = useState(!said);
  const all = useRef(spaces);
  all.current = spaces;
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
  const sidebar = useSidebar();
  const [listing, setListing] = useState(false);
  const activity = useActivity(spaces, listing);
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
      void copy.then(space.follow);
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
    // What others changed while nobody looked, and whether the person may still see it.
    const seen = () => {
      if (document.visibilityState === 'visible') spaces.forEach((space) => void space.follow());
    };
    // A page the browser had put away heard nothing of a sign-out.
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      lapse();
      seen();
    };
    document.addEventListener('visibilitychange', seen);
    addEventListener('pageshow', back);
    const timer = setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    const off = onMirrorLogout(() => {
      if (!signingOut.current) location.replace('/');
    });
    return () => {
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', seen);
      removeEventListener('pageshow', back);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [spaces]);
  useEffect(() => () => all.current.forEach((s) => s.close()), []);
  const spaceList = useMemo(() => {
    /** Takes a deleted space off the page, with every way back into it that a section remembers. */
    const drop = (slug: string) => {
      all.current.find((s) => s.site.slug === slug)?.close();
      setSpaces((list) => list.filter((s) => s.site.slug !== slug));
      // Settings keeps its place, and the drafts in it, but not a way back into the space.
      setVisited(
        (was) =>
          new Map(
            [...was].flatMap(([name, at]) => {
              if (![...at.path, ...at.query.values()].includes(slug)) return [[name, at] as const];
              return name === 'settings' ? [[name, { ...at, href: '/settings/spaces', path: ['spaces'], query: new URLSearchParams() }] as const] : [];
            }),
          ),
      );
      // Which space v1 has selected may have been this one.
      void listSites().then(
        (sites) => {
          for (const space of all.current) {
            const now = sites.find((site) => site.slug === space.site.slug);
            if (now && now.current !== space.site.current) change(space, { current: now.current });
          }
        },
        () => {},
      );
    };
    const change = (space: Space, patch: Partial<Space['site']>) => {
      space.site = { ...space.site, ...patch };
      space.emit();
    };
    return {
      change,
      drop,
      add: (site: Space['site']) => {
        setSpaces((list) => (list.some((s) => s.site.slug === site.slug) ? list : [...list, new Space(site)]));
        // A filter may not show it, and it is what the person just made.
        setFilter('All');
      },
      remove: async (slug: string, principal?: string) => {
        drop(slug);
        const who = await readerOf(slug, principal);
        announceRemoved(slug, who);
        await forgetSpace(slug, who);
      },
    };
  }, []);
  useEffect(
    () =>
      onSpaceRemoved((slug, principal) => {
        spaceList.drop(slug);
        void forgetSpace(slug, principal);
      }),
    [spaceList],
  );
  const unsaved = spaces.some((s) => s.unsaved);
  // A change that is on its way is left without a line of its own where its queue says so.
  const lingering = spaces.some((s) => s.lingering);
  useLeaveWarning(unsaved);
  const groups = useGroups();
  const visible = spaces.filter((s) => filter === 'All' || groups.groupOf(s) === filter);
  const attention = visible.filter((s) => s.needsSignIn).length;
  const leftAt = (section: string) => {
    const href = visited.get(section)?.href;
    return href && withTarget(href, null);
  };
  const session = accountSession({ principal: login.principal ?? undefined, user: login.user ?? {} })!;
  return (
    <AppearanceContext.Provider value={appearance}>
    <AllSpaces.Provider value={spaces}>
    <SpaceList.Provider value={spaceList}>
    <Frame
      page={page}
      // A section is returned to as it was, but without a document open beside it.
      left={leftAt}
      onSearch={() => palette.setOpen(true)}
      add={
        <>
          <NewButton spaces={visible} documents={visited.get('documents')?.href} />
          <NewSheet spaces={visible} documents={visited.get('documents')?.href} />
        </>
      }
      spaces={
        <SpaceLinks
          spaces={spaces}
          visible={visible}
          groupsForViewer={groups}
          filter={filter}
          onFilter={setFilter}
          current={page === 'documents' ? (route.query.get('space') ?? undefined) : undefined}
          onSort={() => setSorting(!sorting)}
        />
      }
      collapsed={sidebar.rail}
      onCollapse={sidebar.toggle}
      activity={{
        working: activity.working,
        failed: activity.failed,
        onOpen: () => {
          activity.markSeen();
          setListing(true);
        },
      }}
      account={
        <>
          <sub-user-menu
            session-url=""
            session={session}
            show="avatar"
            placement="bottom-end"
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
                if (typeof value === 'string' && value.startsWith('mode:')) {
                  appearance.update({ mode: value.slice(5) as Mode });
                  // Choosing the one that is on toggles its mark off, and nothing changes to put it back.
                  (event as CustomEvent).detail.item.checked = true;
                }
                if (value === 'settings') navigate(attention ? '/settings/spaces' : (leftAt('settings') ?? '/settings'));
                if (value === 'v1') location.assign(V1);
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
            <wa-dropdown-item value="settings">
              Settings
              {attention > 0 && (
                <small slot="details">
                  {attention} {attention === 1 ? 'needs' : 'need'} a new sign-in
                </small>
              )}
            </wa-dropdown-item>
            <wa-divider />
            <div className="menu-label" id="mode-label">
              Appearance
            </div>
            {modes.map(([mode, text]) => (
              <wa-dropdown-item
                key={mode}
                type="checkbox"
                value={'mode:' + mode}
                checked={(isDarkOnly(appearance.appearance.theme) ? 'dark' : appearance.appearance.mode) === mode}
                disabled={isDarkOnly(appearance.appearance.theme)}
              >
                {text}
              </wa-dropdown-item>
            ))}
            <wa-divider />
            <wa-dropdown-item value="v1">Back to v1</wa-dropdown-item>
          </sub-user-menu>
          {attention > 0 && (
            <span className="attention" title="Needs a new sign-in">
              <span className="wa-visually-hidden">
                {attention} {attention === 1 ? 'space needs' : 'spaces need'} a new sign-in
              </span>
            </span>
          )}
        </>
      }
    >
      {/* One set of unsaved text for the file page and the panel beside any section. */}
      <FileDrafts>
      <DocPanelProvider spaces={spaces}>
      <Notices>
      <UndoDeletes>
      <DocumentChanges spaces={spaces} />
      <PanelLayout>
      <div className="page" id="page" tabIndex={-1}>
        <PageHead page={page} />
        {(!heard || sorting || lingering || !titles.has(page)) && (
          <div className="wrap notices">
            {!heard && (
              <p role="alert" className="arrived">
                {said}{' '}
                <wa-button size="small" appearance="outlined" onClick={() => setHeard(true)}>
                  OK
                </wa-button>
              </p>
            )}
            {sorting && <SpaceGroups spaces={spaces} groupsForViewer={groups} />}
            {lingering && (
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
    {listing && <ActivityPanel list={activity.list} spaces={spaces.length} onClose={() => setListing(false)} />}
    <Palette
      open={palette.open}
      onClose={() => palette.setOpen(false)}
      spaces={spaces}
      pages={places}
      day={day}
      // Search covers every space, so a result may be in one the sidebar has filtered away.
      onOpen={(slug) => slug && !visible.some((s) => s.site.slug === slug) && setFilter('All')}
    />
    </SpaceList.Provider>
    </AllSpaces.Provider>
    </AppearanceContext.Provider>
  );
}
/** Signed in, and in no space: nothing to open yet, and a way to come back as someone else. */
function NoSpace({ login, said }: { login: Login; said?: string }) {
  const who = login.user?.email ?? login.user?.name;
  return (
    <main className="stopped">
      <img src="/favicon.svg" width="48" height="48" alt="" />
      <h1>You are not in a space yet</h1>
      {said && <p role="alert">{said}</p>}
      <p>
        {who ? `You are signed in as ${who}. ` : ''}Ask someone who manages a space to invite you, and open the link they give you. An invitation to an address works only for whoever signs in with it.
      </p>
      <wa-button href={LOGOUT_URL}>Sign out</wa-button>
    </main>
  );
}

document.documentElement.classList.add('canopy');
followMoved();
// Listens before the page does, so the page never sees the old address.
addEventListener('popstate', followMoved);
followHolds();
// The last appearance chosen in this browser, until sign-in says whose it is.
applyAppearance(readAppearance());
// The page comes with a still copy of the frame. If its skeleton has faded in, ours takes over at once.
const still = document.querySelector('#root .boot-bones');
if (still && getComputedStyle(still).opacity !== '0') handOver();
const root = createRoot(document.getElementById('root')!);
root.render(<Opening />);
// The section is wanted whoever signs in, so its code need not wait for that.
const { section, query } = readLocation();
if (titles.has(section)) sections[section as keyof typeof sections]().then((module) => void here.set(section, module.default), () => {});
const opened = query.get('space');
if (section === 'documents' && opened) void askEarly(opened).catch(() => {});
const leaving = Symbol('leaving');
arrive()
  .then(async (arrival) => {
    if (arrival === 'leaving') throw leaving;
    const login = await whoami(null).catch((error) => {
      // Signed out, with words about the link: they come before the button.
      throw Object.assign(error, { said: arrival.said });
    });
    const sites = await listSites();
    if (!sites.length) return root.render(<NoSpace login={login} said={arrival.said} />);
    copy = openTree(login.user?.email ?? login.principal ?? '', sites.map((site) => site.slug)).catch(() => {});
    const spaces = sites.map((site) => new Space(site));
    // Around the frame as well, so a failure outside a section still leaves words and a button.
    root.render(
      <PageGuard frame={(message) => <main className="stopped">{message}</main>}>
        <App login={login} spaces={spaces} said={arrival.said} />
      </PageGuard>,
    );
  })
  .catch((error) => {
    // Another page is on its way: the still one stays until it comes.
    if (error === leaving) return;
    if (error.status === 401) void clearTree().catch(() => {});
    root.render(
      <main className="stopped">
        <img src="/favicon.svg" width="48" height="48" alt="" />
        {error.said && <p role="alert">{error.said}</p>}
        {error.status === 401 ? (
          <wa-button variant="brand" href={LOGIN_URL + '?returnTo=' + encodeURIComponent(location.pathname + location.search)}>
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
