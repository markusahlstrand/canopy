import { setAddress, useRoute } from '../route';

/** What the Inbox shows beside its list. The address says it, so Back, a reload and a link from elsewhere all work. */
export type Place = { kind: 'you'; flow?: string } | { kind: 'thread'; id: string } | { kind: 'addresses' };

export function usePlace(): { place: Place; /** Chosen, and not only what stands there while nothing is. */ chosen: boolean } {
  const { query } = useRoute();
  const id = query.get('thread');
  if (id) return { place: { kind: 'thread', id }, chosen: true };
  if (query.get('show') === 'addresses') return { place: { kind: 'addresses' }, chosen: true };
  // A flow's page links here with its id, to show only what it waits on.
  const flow = query.get('flow') || undefined;
  return { place: { kind: 'you', flow }, chosen: !!flow || query.get('show') === 'you' };
}
export const hrefOf = (place: Place | null) =>
  !place ? '/inbox' : place.kind === 'thread' ? '/inbox?' + new URLSearchParams({ thread: place.id }) : '/inbox?show=' + place.kind;

const opened = 'inboxOpened';
/** Opening pushes one entry, so that Back is the list again; going from one to the next replaces it. */
export function openPlace(place: Place) {
  const again = !!history.state?.[opened];
  setAddress(hrefOf(place), again, { [opened]: true });
}
export function closePlace() {
  if (history.state?.[opened]) history.back();
  else setAddress(hrefOf(null), true);
}
