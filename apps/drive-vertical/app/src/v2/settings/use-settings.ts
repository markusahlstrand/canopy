import { useEffect, useRef, useState } from 'react';
import { getSpaceSettings, updateSpaceSettings } from '../../api';
import type { SpaceSettings } from '../../../../src/space-settings';
import { holdReload } from '../../updated';
import { useActive, type Space } from '../data';
import { useHash } from '../route';
import { keepSettings } from '../space-views';
import { stillThere } from './space';
import { why } from './why';

export type Settings = {
  settings?: SpaceSettings;
  unread: string;
  /** Saves a change made to what is there now: the server takes the whole of it, and someone may have changed the rest. */
  change: (patch: (now: SpaceSettings) => SpaceSettings) => Promise<void>;
};
/** One space's settings, read when its page is shown and saved a part at a time. */
export function useSettings(space: Space): Settings {
  const { slug } = space.site;
  const active = useActive();
  const [settings, set] = useState<SpaceSettings>();
  const [unread, setUnread] = useState('');
  const saves = useRef(0);
  useEffect(() => {
    if (!active) return;
    let left = false;
    const began = saves.current;
    void stillThere(slug)
      .then(() => getSpaceSettings(slug))
      .then(
        (now) => {
          // One begun before a save may be older than it.
          if (left || began !== saves.current) return;
          set(now);
          setUnread('');
        },
        (e) => !left && setUnread(why(e)),
      );
    return () => void (left = true);
  }, [active, slug]);
  const change: Settings['change'] = async (patch) => {
    saves.current++;
    const now = await getSpaceSettings(slug);
    // What it is changed on is shown also when the change is refused.
    set(now);
    const saved = await updateSpaceSettings(patch(now), slug);
    set(saved);
    keepSettings(space, saved);
  };
  return { settings, unread, change };
}

/** Something under way in one part of the page: one at a time, and how it went. */
export function useWork(slug: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [said, say] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  async function work(task: () => Promise<string>, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setError('');
    say('');
    const letGo = holdReload();
    try {
      await stillThere(slug);
      const done = await task();
      if (!alive.current) return;
      say(done);
      after?.();
    } catch (e) {
      if (alive.current) setError(why(e));
    } finally {
      letGo();
      if (alive.current) setBusy(false);
    }
  }
  const clear = () => {
    setError('');
    say('');
  };
  return { busy, error, said, work, clear };
}

/** For the heading of a part that other pages link to (`#space-mail`): shows it, once it is `there`, and puts the keyboard on it. */
export function useArrival<T extends HTMLElement>(hash: string, there: boolean) {
  const heading = useRef<T>(null);
  const active = useActive();
  const asked = useHash() === hash;
  useEffect(() => {
    if (!active || !asked || !there) return;
    heading.current?.scrollIntoView({ block: 'center' });
    heading.current?.focus({ preventScroll: true });
  }, [active, asked, there]);
  return heading;
}
