import { useEffect, useRef, useState } from 'react';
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

/** The sidebar toggle. The panel itself is SpaceGroups, at the top of the page. */
export function SortSpaces({
  spaces,
  groupsForViewer,
  open,
  onToggle,
}: GroupsProps & { open: boolean; onToggle: () => void }) {
  const unsorted = spaces.filter((s) => groupsForViewer.groupOf(s) === 'Not sorted').length;
  return (
    <button type="button" className="quiet" data-closes-menu aria-expanded={open} onClick={onToggle}>
      Sort spaces{unsorted ? ' · ' + unsorted + ' not sorted' : ''}
    </button>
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
