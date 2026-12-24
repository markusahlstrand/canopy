import { useContext, useEffect, useState } from 'react';
import { Active, AllSpaces, useActive, type SectionProps } from '../data';
import Connections from '../connections';
import { navigate, useRoute } from '../route';
import { Unavailable } from '../ui';
import { useLeaveWarning } from '../unsaved';
import AppearanceTab from './appearance';
import SpacePage, { type Drafts } from './space';
import Spaces from './spaces';
import Viewers from './viewers';
import './style.css';

const TABS = [
  ['appearance', 'Appearance', '/settings'],
  ['connections', 'Connections', '/settings/connections'],
  ['spaces', 'Spaces', '/settings/spaces'],
  ['viewers', 'Viewers', '/settings/viewers'],
] as const;

/** Settings in four tabs, each with an address of its own. A space's page is under Spaces. */
/** A bad percent sign in an address is not a space, rather than an error. */
function decoded(slug: string) {
  try {
    return decodeURIComponent(slug);
  } catch {
    return undefined;
  }
}

export default function Settings({ visible, current, name, email }: SectionProps) {
  const [tab = 'appearance', slug, ...rest] = useRoute().path;
  const active = useActive();
  // Edits not saved yet stay while another tab or section is looked at.
  const [drafts, setDrafts] = useState<Drafts>({});
  // A space that is gone has nothing left to save. One only hidden by a filter is still in this list.
  const existing = useContext(AllSpaces);
  useEffect(() => {
    const gone = Object.keys(drafts).filter((slug) => !existing.some((s) => s.site.slug === slug));
    if (gone.length) setDrafts((now) => Object.fromEntries(Object.entries(now).filter(([slug]) => !gone.includes(slug))));
  }, [existing, drafts]);
  const unsaved = Object.keys(drafts).length > 0;
  useLeaveWarning(unsaved);
  // An account or space already visited keeps what was opened there: its form, its progress.
  const [seen, setSeen] = useState(() => new Set([tab]));
  useEffect(() => setSeen((was) => (was.has(tab) ? was : new Set(was).add(tab))), [tab]);
  // Spaces opened keep their page behind the others, so a sign-in half done there is not lost by looking elsewhere.
  const named = tab === 'spaces' && slug && !rest.length ? decoded(slug) : undefined;
  const here = named;
  const [opened, setOpened] = useState<string[]>([]);
  useEffect(() => setOpened((was) => (here && !was.includes(here) ? [...was, here] : was.filter((s) => existing.some((x) => x.site.slug === s)))), [here, existing]);
  const known = TABS.some(([id]) => id === tab) && !rest.length && (!slug || (tab === 'spaces' && named !== undefined));
  return (
    <div className="settings-page">
      <nav className="settings-tabs" aria-label="Settings">
        {TABS.map(([id, label, href]) => (
          <a
            key={id}
            href={href}
            aria-current={tab === id ? 'page' : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              navigate(href);
            }}
          >
            {label}
            {id === 'spaces' && visible.some((s) => s.needsSignIn) && (
              <span className="attention" title="Needs a new sign-in">
                <span className="wa-visually-hidden">, needs a new sign-in</span>
              </span>
            )}
          </a>
        ))}
      </nav>
      {unsaved && (
        <p className="muted" role="status">
          Leaving now will lose unsaved changes.
        </p>
      )}
      {!known && <Unavailable />}
      {known && tab === 'appearance' && <AppearanceTab name={name} email={email} />}
      {(tab === 'connections' || seen.has('connections')) && (
        <div hidden={tab !== 'connections'}>
          {/* Behind another tab it is as inactive as behind another section: no dialog stays open over it. */}
          <Active.Provider value={active && tab === 'connections'}>
            <Connections current={current} />
          </Active.Provider>
        </div>
      )}
      {known && tab === 'viewers' && <Viewers visible={visible} current={current} />}
      {known && tab === 'spaces' && !slug && <Spaces visible={visible} />}
      {(here && !opened.includes(here) ? [...opened, here] : opened).map((s) => (
        <div key={s} hidden={!known || s !== here}>
          <Active.Provider value={active && known && s === here}>
            <SpacePage slug={s} drafts={drafts} setDrafts={setDrafts} />
          </Active.Provider>
        </div>
      ))}
    </div>
  );
}
