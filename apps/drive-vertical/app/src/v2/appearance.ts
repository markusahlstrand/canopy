import { createContext, useContext, useEffect, useState } from 'react';
import { isDarkOnly, themeOf, type ThemeId } from './themes';

export type Mode = 'system' | 'light' | 'dark';
export type Density = 'comfortable' | 'compact';
export type Appearance = { theme: ThemeId; mode: Mode; density: Density };
export const DEFAULT_APPEARANCE: Appearance = { theme: 'canopy', mode: 'system', density: 'comfortable' };

/*
 * Canopy has no per-person settings store yet, so appearance lives in this browser's
 * localStorage, keyed by who is signed in (as the space groups are). It does not follow
 * someone to another device. `LAST` is the last choice made here, applied before sign-in
 * answers so the page does not flash the default first.
 */
const LAST = 'canopy.v2.appearance';
const keyFor = (viewer: string | null) => JSON.stringify([LAST, viewer]);

function parse(raw: string | null): Appearance | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Appearance>;
    return {
      theme: value.theme && themeOf(value.theme) ? value.theme : DEFAULT_APPEARANCE.theme,
      mode: value.mode === 'light' || value.mode === 'dark' ? value.mode : 'system',
      density: value.density === 'compact' ? 'compact' : 'comfortable',
    };
  } catch {
    return null;
  }
}
function stored(key: string) {
  try {
    return parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}
export function readAppearance(viewer?: string | null): Appearance {
  return (viewer !== undefined ? stored(keyFor(viewer)) : null) ?? stored(LAST) ?? DEFAULT_APPEARANCE;
}

const systemDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
export const isDark = (a: Appearance, system = systemDark()) =>
  isDarkOnly(a.theme) || (a.mode === 'system' ? system : a.mode === 'dark');

/** Puts a choice on <html>: the theme class, `wa-dark`, and compact density. */
export function applyAppearance(a: Appearance, system = systemDark()) {
  const root = document.documentElement;
  for (const name of [...root.classList]) if (name.startsWith('theme-')) root.classList.remove(name);
  root.classList.add('theme-' + a.theme);
  root.classList.toggle('wa-dark', isDark(a, system));
  root.classList.toggle('density-compact', a.density === 'compact');
}

/** The signed-in person's appearance, kept on <html>, in storage, and across tabs. */
export function useAppearance(viewer: string | null) {
  const [appearance, setAppearance] = useState(() => readAppearance(viewer));
  const [system, setSystem] = useState(systemDark);
  const [temporary, setTemporary] = useState(false);
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setSystem(query.matches);
    const storage = (e: StorageEvent) => {
      if (e.key === keyFor(viewer)) setAppearance(parse(e.newValue) ?? DEFAULT_APPEARANCE);
    };
    query.addEventListener('change', change);
    addEventListener('storage', storage);
    return () => {
      query.removeEventListener('change', change);
      removeEventListener('storage', storage);
    };
  }, [viewer]);
  useEffect(() => applyAppearance(appearance, system), [appearance, system]);
  function update(patch: Partial<Appearance>) {
    const next = { ...appearance, ...patch };
    setAppearance(next);
    try {
      localStorage.setItem(keyFor(viewer), JSON.stringify(next));
      localStorage.setItem(LAST, JSON.stringify(next));
    } catch {
      setTemporary(true);
    }
  }
  return { appearance, update, dark: isDark(appearance, system), temporary };
}
export type AppearanceControl = ReturnType<typeof useAppearance>;
export const AppearanceContext = createContext<AppearanceControl | null>(null);
export const useAppearanceControl = () => useContext(AppearanceContext)!;
