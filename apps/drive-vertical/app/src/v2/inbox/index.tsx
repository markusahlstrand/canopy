import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useActive, type SectionProps } from '../data';
import { Corrections } from '../memory/corrections';
import { Empty, Loading } from '../ui';
import { Addresses, Attention } from './attention';
import { Decisions } from './decisions';
import { useInboxSpace, useMessageInbox } from './inbox-state';
import { InboxList } from './list';
import { closePlace, openPlace, usePlace, type Place } from './place';
import { Back, Reading } from './reading';
import './style.css';

/**
 * What waits for the person and their conversations in one list, and beside it the one that is open. Where
 * there is no room for both, the list is the page and what is opened takes its place, with a way back.
 */
export default function Inbox({ visible }: SectionProps) {
  const active = useActive();
  const { inbox, error } = useMessageInbox(active);
  const space = useInboxSpace(inbox?.ready ? inbox.slug : null);
  const { place, chosen } = usePlace();
  const [decisions, setDecisions] = useState<number>();
  const [problems, setProblems] = useState<number>();
  const list = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const at = useRef(0);
  const open = useCallback((next: Place) => {
    at.current = scrollY;
    openPlace(next);
  }, []);
  // Alone on the page, each keeps its own place in it: what is opened starts at its top, and the list is found as it was left.
  const alone = () => !list.current?.offsetParent;
  const key = place.kind === 'thread' ? place.id : place.kind;
  const was = useRef(chosen);
  useLayoutEffect(() => {
    if (!active) return;
    pane.current!.scrollTop = 0;
    if (chosen && alone()) {
      scrollTo(0, 0);
      pane.current!.focus({ preventScroll: true });
    } else if (was.current && !chosen) {
      if (!pane.current!.offsetParent) scrollTo(0, at.current);
      list.current?.querySelector<HTMLElement>('[data-last]')?.focus({ preventScroll: true });
    }
    was.current = chosen;
  }, [chosen, key, active]);
  function next(id: string) {
    if (alone()) return closePlace();
    const rows = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-thread]') ?? []).map((e) => e.dataset.thread!);
    const i = rows.indexOf(id);
    const to = rows[i + 1] ?? rows[i - 1];
    if (to) openPlace({ kind: 'thread', id: to });
    else closePlace();
  }
  return (
    <div className="inbox-two" data-open={chosen || undefined}>
      <div className="inbox-list" ref={list}>
        <InboxList inbox={inbox} error={error} space={space} place={place} decisions={decisions} problems={problems} onOpen={open} />
      </div>
      <div className="inbox-pane" ref={pane} tabIndex={-1}>
        {/* Kept while something else is open: what is picked in it, and its count in the list. */}
        <div hidden={place.kind !== 'you'}>
          <Back onClose={closePlace} />
          <Corrections>
            <Decisions visible={visible} addressReview flow={place.kind === 'you' ? place.flow : undefined} onCount={setDecisions} />
          </Corrections>
          <Attention visible={visible} onCount={setProblems} />
        </div>
        {place.kind === 'addresses' && (
          <>
            <Back onClose={closePlace} />
            <Addresses visible={visible} />
          </>
        )}
        {place.kind === 'thread' &&
          (space ? (
            <Reading key={place.id} space={space} threadId={place.id} onClose={closePlace} onDone={() => next(place.id)} />
          ) : (
            <>
              <Back onClose={closePlace} />
              {inbox === undefined && !error ? <Loading as="rows" rows={3}>Loading conversation…</Loading> : <Empty>This conversation can’t be opened.</Empty>}
            </>
          ))}
      </div>
    </div>
  );
}
