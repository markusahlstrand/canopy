import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type WaDropdown from '@awesome.me/webawesome/dist/components/dropdown/dropdown.js';
import { url } from './documents/links';
import { follow } from './frame';
import { accent } from './space-color';
import type { Space } from './data';

const groups = ['Not sorted', 'Personal', 'Work'] as const;
type Group = (typeof groups)[number];

// Each space has its own viewer identity. Preferences never enter request headers.
function keyFor(space: Space) {
  return JSON.stringify(['canopy.v2.group', space.site.slug, space.viewer]);
}
function read(space: Space): Group {
  const guess = space.site.icon === 'home' ? 'Personal' : 'Not sorted';
  if (!space.viewer) return guess;
  try {
    const saved = localStorage.getItem(keyFor(space));
    return groups.find((group) => group === saved) ?? guess;
  } catch {
    return guess;
  }
}

export function useGroups() {
  const [choices, setChoices] = useState(new Map<string, Group>());
  const [temporary, setTemporary] = useState(false);
  function groupOf(space: Space) {
    return choices.get(keyFor(space)) ?? read(space);
  }
  function choose(space: Space, group: Group) {
    const key = keyFor(space);
    setChoices((current) => new Map(current).set(key, group));
    try {
      localStorage.setItem(key, group);
    } catch {
      setTemporary(true);
    }
  }
  return { groupOf, choose, temporary };
}

type GroupsProps = { spaces: Space[]; groupsForViewer: ReturnType<typeof useGroups> };

const filters = ['All', 'Personal', 'Work'];

/** The spaces in the sidebar, and the choice of which of them the pages show. The panel that sorts them is SpaceGroups. */
export function SpaceLinks({
  spaces,
  visible,
  groupsForViewer,
  filter,
  onFilter,
  current,
  onSort,
}: GroupsProps & { visible: Space[]; filter: string; onFilter: (filter: string) => void; /** The space open in Documents. */ current?: string; onSort: () => void }) {
  const unsorted = spaces.filter((s) => groupsForViewer.groupOf(s) === 'Not sorted').length;
  const menu = useRef<WaDropdown>(null);
  const latest = useRef({ onFilter, onSort });
  latest.current = { onFilter, onSort };
  useEffect(() => {
    const element = menu.current!;
    const select = (event: Event) => {
      const item = (event as CustomEvent<{ item: { value?: string; checked?: boolean } }>).detail.item;
      if (item.value === 'sort') return latest.current.onSort();
      // Choosing the one that is on toggles its mark off, and nothing changes to put it back.
      item.checked = true;
      latest.current.onFilter(item.value ?? 'All');
    };
    element.addEventListener('wa-select', select);
    return () => element.removeEventListener('wa-select', select);
  }, []);
  return (
    <nav slot="spaces" className="space-links" aria-label="Spaces">
      <header>
        <span aria-hidden>Spaces</span>
        <wa-dropdown ref={(e) => void (menu.current = e)} placement="bottom-end">
          <wa-button slot="trigger" appearance="plain" with-caret>
            <span className="wa-visually-hidden">Show spaces: </span>
            {filter}
          </wa-button>
          {filters.map((f) => (
            <wa-dropdown-item key={f} type="checkbox" value={f} checked={filter === f} data-closes-menu>
              {f}
            </wa-dropdown-item>
          ))}
          <wa-divider />
          <wa-dropdown-item value="sort" data-closes-menu>
            Sort spaces{unsorted ? ' · ' + unsorted + ' not sorted' : ''}
          </wa-dropdown-item>
        </wa-dropdown>
      </header>
      {visible.map((s) => (
        <a
          key={s.site.slug}
          href={url(s)}
          title={s.site.name + (s.needsSignIn ? ' (needs a new sign-in)' : '')}
          aria-current={current === s.site.slug ? 'true' : undefined}
          style={(s.site.color ? { '--space-color': s.site.color } : accent(s.site.slug)) as CSSProperties}
          onClick={follow}
        >
          <span className="swatch" aria-hidden />
          <span className="label">{s.site.name}</span>
          {s.needsSignIn && (
            <span className="attention">
              <span className="wa-visually-hidden">, needs a new sign-in</span>
            </span>
          )}
        </a>
      ))}
      {!visible.length && <small className="none">None here. Sort them in the menu above.</small>}
    </nav>
  );
}

export function SpaceGroups({ spaces, groupsForViewer }: GroupsProps) {
  const { groupOf, choose, temporary } = groupsForViewer;
  // The toggle lives in the sidebar, possibly far below the top of the page, so bring the panel to the viewer.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => panel.current?.focus(), []);
  return (
    <section ref={panel} tabIndex={-1} className="panel editor groups" aria-label="Sort spaces">
      <p>Home suggests Personal. Unsorted spaces appear only in All. Your choices change this view, never access.</p>
      {spaces.map((s) => (
        <div key={s.site.slug} className="tools">
          <strong className="grow">{s.site.name}</strong>
          <wa-select
            disabled={!s.viewer}
            size="small"
            label={s.site.name}
            className="wa-visually-hidden-label"
            value={groupOf(s) === 'Not sorted' ? 'unsorted' : groupOf(s)}
            onChange={(e) => {
              const value = (e.currentTarget as HTMLSelectElement).value;
              choose(s, groups.find((g) => g === value) ?? 'Not sorted');
            }}
          >
            {groups.map((g) => (
              <wa-option key={g} value={g === 'Not sorted' ? 'unsorted' : g}>
                {g}
              </wa-option>
            ))}
          </wa-select>
        </div>
      ))}
      <small>
        {temporary ? 'Browser storage unavailable. Changes last only in this tab.' : 'Saved for you in this browser.'}
      </small>
    </section>
  );
}
