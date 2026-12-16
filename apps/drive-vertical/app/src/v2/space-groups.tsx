import { useState } from 'react';
import type { Space } from './data';

const groups = ['Not sorted', 'Personal', 'Work'] as const;
type Group = (typeof groups)[number];

// The task read identifies the viewer inside this space, even when /me has
// no principal on the default site. Preferences never enter request headers.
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

export function SpaceGroups({
  spaces,
  groupsForViewer,
}: {
  spaces: Space[];
  groupsForViewer: ReturnType<typeof useGroups>;
}) {
  const [open, setOpen] = useState(false);
  const { groupOf, choose, temporary } = groupsForViewer;
  const unsorted = spaces.filter((s) => groupOf(s) === 'Not sorted').length;
  return (
    <div className="groups">
      <wa-button size="small" appearance="plain" aria-expanded={open} onClick={() => setOpen(!open)}>
        Sort spaces{unsorted ? ' · ' + unsorted + ' not sorted' : ''}
      </wa-button>
      {open && (
        <section className="panel editor" aria-label="Sort spaces">
          <p>
            Home suggests Personal. Unsorted spaces appear only in All. Your choices change this view, never access.
          </p>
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
            {temporary
              ? 'Browser storage unavailable. Changes last only in this tab.'
              : 'Saved for you in this browser.'}
          </small>
        </section>
      )}
    </div>
  );
}
