import { createContext, useContext, useState, type ReactNode } from 'react';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';

type Fields = {
  details: { description: string; labels: string; revision: number };
  pin: string;
  comment: { body: string; key: string; pending?: boolean; error?: string };
};
function identity(value: Fields[keyof Fields] | undefined) {
  return typeof value === 'object' && 'key' in value ? value.key : value;
}
type Store = Map<string, Fields[keyof Fields]>;
const Context = createContext<ReturnType<typeof useDraftStore> | null>(null);
function useDraftStore() {
  const [values, set] = useState<Store>(() => new Map());
  useLeaveWarning(values.size > 0);
  return { values, set };
}
export function FileDrafts({ children }: { children: ReactNode }) {
  const store = useDraftStore();
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

// Breadcrumbs, history and filters unmount individual file panels. Only
// discard a saved field if it still contains the draft that was submitted.
export function useFileDraft<K extends keyof Fields>(space: Space, id: string, field: K) {
  const { values, set } = useContext(Context)!;
  const key = JSON.stringify([space.site.slug, id, field]);
  const value = values.get(key) as Fields[K] | undefined;
  function change(next: Fields[K] | undefined) {
    set((previous) => {
      if (next === undefined && identity(previous.get(key)) !== identity(value)) return previous;
      const updated = new Map(previous);
      if (next === undefined) updated.delete(key);
      else updated.set(key, next);
      return updated;
    });
  }
  return [value, change] as const;
}
