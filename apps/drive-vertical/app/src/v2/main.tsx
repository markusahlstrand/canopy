import { createRoot } from 'react-dom/client';
import { useEffect, useState, useSyncExternalStore, useMemo, useRef } from 'react';
import { Sun, Inbox, CalendarDays, ListChecks, Files, Brain, ArrowLeft, Clock, CircleCheck } from 'lucide-react';
import type {} from '@substrat-run/elements/jsx';
import '@substrat-run/elements/controls';
import '@substrat-run/elements/user-menu';
import '@substrat-run/elements/themes/base.css';
import './elements/app-shell';
import './theme.css';
import { formatTime, formatLongDay, today, touches } from '../schedule-dates';
import { listSites, whoami, flowDeliveries, LOGIN_URL, LOGOUT_URL, type DeliveryView } from '../api';
import { accountSession } from '../account-session';
import { clearMirror, onMirrorLogout } from '../scope-mirror';
import { Space } from './data';
import { Tasks, QuickAdd } from './tasks';

const pages = [
  ['', 'My Day', Sun],
  ['inbox', 'Inbox', Inbox],
  ['calendar', 'Calendar', CalendarDays],
  ['tasks', 'Tasks', ListChecks],
  ['documents', 'Documents', Files],
  ['memory', 'Memory', Brain],
] as const;
const route = () => location.pathname.replace(/^\/v2\/?/, '').replace(/\/$/, '');
const filters = ['All', 'Personal', 'Work'];
type Login = Awaited<ReturnType<typeof whoami>>;

function App({ login, spaces }: { login: Login; spaces: Space[] }) {
  const signingOut = useRef(false);
  const [page, navigate] = useState(route);
  const [day, setDay] = useState(today);
  const [filter, setFilter] = useState('All');
  const [approvals, setApprovals] = useState<DeliveryView[]>();
  const [failed, setFailed] = useState(false);
  const [dark, setDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches);
  const watch = useMemo(
    () => (notify: () => void) => {
      const off = spaces.map((s) => s.subscribe(notify));
      return () => off.forEach((f) => f());
    },
    [spaces],
  );
  useSyncExternalStore(watch, () => spaces.map((s) => s.revision()).join(','));
  useEffect(() => {
    document.documentElement.classList.toggle('wa-dark', dark);
  }, [dark]);
  useEffect(() => {
    let ticket = 0;
    let current = today();
    spaces.forEach((s) => s.start(current));
    function refresh() {
      if (document.hidden) return;
      if (current !== today()) {
        current = today();
        spaces.forEach((s) => s.calendar(current));
        setDay(current);
      }
      const request = ++ticket;
      flowDeliveries({ state: 'proposed' }).then(
        (rows) => {
          if (ticket === request) {
            setApprovals(rows);
            setFailed(false);
          }
        },
        () => {
          if (ticket === request) {
            setApprovals(undefined);
            setFailed(true);
          }
        },
      );
    }
    refresh();
    const timer = setInterval(refresh, 60000);
    const back = () => navigate(route());
    addEventListener('popstate', back);
    document.addEventListener('visibilitychange', refresh);
    const off = onMirrorLogout(() => {
      if (!signingOut.current) location.replace('/');
    });
    return () => {
      off();
      clearInterval(timer);
      removeEventListener('popstate', back);
      document.removeEventListener('visibilitychange', refresh);
      spaces.forEach((s) => s.close());
    };
  }, [spaces]);
  const visible = spaces.filter((s) => filter === 'All' || filter === (s.site.icon === 'home' ? 'Personal' : 'Work'));
  const myDay = page === '';
  const loading = visible.some((s) => s.loading);
  const heading = pages.find(([path]) => path === page)?.[1];
  return (
    <canopy-app-shell>
      <div slot="brand" className="brand">
        <img src="/favicon.svg" width="32" alt="" />
        Canopy
      </div>
      <div slot="account" className="tools">
        <wa-switch checked={dark} onChange={() => setDark(!dark)}>
          Dark
        </wa-switch>
        <sub-user-menu
          session-url=""
          session={accountSession({ principal: login.principal ?? undefined, user: login.user ?? {} })}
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
            el.addEventListener('sub-sign-out', logout);
            return () => el.removeEventListener('sub-sign-out', logout);
          }}
        />
      </div>
      <div slot="navigation" className="links">
        {pages.map(([path, label, Icon]) => (
          <a
            key={path}
            href={path ? '/v2/' + path : '/v2'}
            aria-current={page === path ? 'page' : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              history.pushState(null, '', e.currentTarget.href);
              navigate(path);
              window.scrollTo(0, 0);
            }}
          >
            <Icon size={18} />
            {label}
          </a>
        ))}
        <a href="/">
          <ArrowLeft size={18} />
          Back to v1
        </a>
      </div>
      <div className="page">
        <div className="tools">
          <div>
            <small>{formatLongDay(day)}</small>
            <h1>{heading ?? 'Page unavailable'}</h1>
          </div>
          <div className="tools">
            {filters.map((f) => (
              <wa-button
                size="small"
                key={f}
                variant={filter === f ? 'brand' : 'neutral'}
                appearance={filter === f ? 'filled' : 'outlined'}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {f}
              </wa-button>
            ))}
          </div>
        </div>
        {visible.map((s) => (
          <div key={s.site.slug}>
            {[...s.errors].map(([key, msg]) => (
              <wa-callout key={key} variant="warning">
                {s.site.name} · {key} · {msg}{' '}
                <wa-button size="small" onClick={s.refresh}>
                  Refresh
                </wa-button>
              </wa-callout>
            ))}
            {s.settings &&
              [...s.pending.values()].map((c) =>
                c.error ? (
                  <wa-callout key={c.id} variant="danger" role="alert">
                    {s.site.name} · {c.title} · {c.error}{' '}
                    <wa-button size="small" disabled={!s.writable} onClick={() => s.send(c)}>
                      Retry
                    </wa-button>{' '}
                    <wa-button size="small" onClick={() => s.discard(c.id)}>
                      Discard
                    </wa-button>
                  </wa-callout>
                ) : (
                  <div className="row" role="status" key={c.id}>
                    <wa-spinner />
                    {c.title} · Saving to {s.site.name}
                  </div>
                ),
              )}
          </div>
        ))}
        <div hidden={page !== 'tasks'}>
          <QuickAdd spaces={visible.filter((s) => s.writable)} day={day} />
        </div>
        {myDay && <Agenda visible={visible} day={day} approvals={approvals} failed={failed} loading={loading} />}
        {myDay || page === 'tasks' ? (
          <Tasks visible={visible} day={day} myDay={myDay} loading={loading} />
        ) : (
          <p className="row">
            This section isn’t available in v2 yet. <a href="/">Open Canopy v1</a>
          </p>
        )}
        <footer>
          Personal includes spaces with the home icon. All others are Work. Filters only narrow your view.
          <p>V2 has no offline copy. Reloading loses unsaved changes, including failed saves.</p>
        </footer>
      </div>
    </canopy-app-shell>
  );
}
function Agenda({
  visible,
  day,
  approvals,
  failed,
  loading,
}: {
  visible: Space[];
  day: string;
  approvals?: DeliveryView[];
  failed: boolean;
  loading: boolean;
}) {
  const ready = visible.filter((s) => s.settings);
  const waiting = approvals?.filter((d) => ready.some((s) => s.site.slug === d.space));
  const events = visible
    .flatMap((s) => s.events.filter((e) => touches(e, day)).map((e) => ({ e, s })))
    .sort((a, b) => Number(b.e.allDay) - Number(a.e.allDay) || Date.parse(a.e.start) - Date.parse(b.e.start));
  return (
    <>
      <h2>
        <Clock size={18} />
        Agenda
      </h2>
      <div className="panel">
        {events.map(({ s, e }) => (
          <div key={s.site.slug + ':' + e.id} className="row">
            <time>{e.allDay ? 'All day' : formatTime(e.start)}</time>
            <div className="grow">
              {e.title}
              {e.location && <small> · {e.location}</small>}
            </div>
            <small>{s.site.name}</small>
          </div>
        ))}
        {!events.length && <p className="row muted">{loading ? 'Loading…' : 'No events to show today.'}</p>}
      </div>
      {!!waiting?.length && (
        <>
          <h2>
            <CircleCheck size={18} />
            Waiting for you
          </h2>
          <div className="panel">
            {waiting.map((d) => (
              <div className="row" key={[d.space, d.flowId, d.fileId, d.versionId].join(':')}>
                <div className="grow">
                  {d.fileName} · {d.flowName}
                </div>
                <small>{ready.find((s) => s.site.slug === d.space)?.site.name}</small>
                <a href="/">Review in v1</a>
              </div>
            ))}
          </div>
        </>
      )}
      {failed && <p>Could not load approvals.</p>}
    </>
  );
}
document.documentElement.classList.add('canopy');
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
