import { useEffect, useState } from 'react';
import { getSpaceViews } from '../api';
import type { SpaceViews } from '../space-views';
import type { SpaceSettings } from '../../../src/space-settings';
import { useActive, type Space } from './data';

const kept = new WeakMap<Space, SpaceViews>();

/** What the space opens as, kept in this browser so a page knows at once whether a view or the folders are coming. */
const OPENS = 'space-opens-as';
function opens(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(OPENS) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}
export const opensAs = (slug: string) => opens()[slug] ?? null;

function keep(space: Space, views: SpaceViews) {
  kept.set(space, views);
  const { [space.site.slug]: was, ...others } = opens();
  if ((was ?? null) === views.defaultView) return;
  try {
    localStorage.setItem(OPENS, JSON.stringify(views.defaultView ? { ...others, [space.site.slug]: views.defaultView } : others));
  } catch {
    /* Without storage the folders show for a moment first. */
  }
}
/** Settings that were just saved, for whoever shows them elsewhere. Only who manages the space saves any. */
export function keepSettings(space: Space, { views = [], defaultView, categories = [] }: SpaceSettings) {
  keep(space, {
    views,
    defaultView: views.some((view) => view.id === defaultView) ? defaultView! : null,
    categories: categories.map(({ id, name }) => ({ id, name })),
    canManage: true,
  });
}

/** The space's categories and views, which everyone in it may read. */
export function useSpaceViews(space: Space, ask = true): { data?: SpaceViews; failed: boolean } {
  const active = useActive();
  const [, draw] = useState(0);
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (!active || !ask) return;
    let left = false;
    getSpaceViews(space.site.slug).then(
      (views) => {
        // An answer without them is from a server that has none.
        if (left || !Array.isArray(views?.views) || !Array.isArray(views.categories)) return void (left || fail(true));
        keep(space, views);
        fail(false);
        draw((n) => n + 1);
      },
      () => left || fail(true),
    );
    return () => void (left = true);
  }, [space, active, ask]);
  return { data: kept.get(space), failed };
}
