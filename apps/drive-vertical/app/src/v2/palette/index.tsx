import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowLeft, Brain, Building2, CalendarDays, CircleCheck, CornerDownLeft, FileText, MapPin, MessagesSquare, PanelsTopLeft, Search, Sparkles, User, X,
} from 'lucide-react';
import type { AssistantModel } from '@substrat-run/elements/assistant-model';
import { MAX_QUESTION_CHARS } from '../../../../src/assistant-contract';
import { addDays, formatDays } from '../../schedule-dates';
import { reads, REFUSED, useReads, type Result, type Space } from '../data';
import { useInboxSpace, useMessageInbox } from '../inbox/inbox-state';
import { navigate } from '../route';
import { Loading } from '../ui';
import { accepted, ASK, activeRow, groupResults, leftOut, moved, SHORTEST, type Found, type Item, type Kind, type Page } from './results';
import { isApple, opensPalette, shortcutOf } from './shortcut';
import './style.css';

// Only someone who asks downloads the assistant.
const AskPanel = lazy(() => import('./ask-panel'));
const apple = isApple();
const shortcut = shortcutOf(apple);
const askKeys = shortcutOf(apple, '↵');
const icons: Record<Kind, typeof Search> = {
  page: PanelsTopLeft, document: FileText, task: CircleCheck, event: CalendarDays, person: User, organization: Building2, place: MapPin, conversation: MessagesSquare,
};

/** Whether the palette is open, and the shortcut that opens it from anywhere on the page. */
export function usePalette() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!opensPalette(e, apple)) return;
      // Firefox and Chrome put Ctrl+K in the address bar otherwise.
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return { open, setOpen };
}

/** The way in for a mouse, a thumb, and whoever has not learned the keys yet. */
export function SearchButton({ onOpen, compact, slot }: { onOpen: () => void; compact?: boolean; slot: string }) {
  return (
    <button
      type="button"
      slot={slot}
      className={compact ? 'open-palette compact' : 'open-palette'}
      aria-label="Search or ask"
      aria-keyshortcuts={shortcut.aria}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <Search size={compact ? 20 : 16} aria-hidden />
      {!compact && (
        <>
          <span>Search or ask</span>
          <kbd aria-hidden>{shortcut.label}</kbd>
        </>
      )}
    </button>
  );
}

type Props = {
  onClose: () => void;
  /** Every space the person can read, whatever the sidebar shows. */
  spaces: Space[];
  pages: Page[];
  day: string;
  /** Called before a result opens, so the shell can show the space it is in. */
  onOpen: (space?: string) => void;
};
/**
 * Search and Ask Canopy in one dialog. Search reads what the v2 sections read, as the same person,
 * so a result is never something they could not open. A conversation with the assistant outlives
 * the dialog.
 */
export function Palette({ open, ...props }: Props & { open: boolean }) {
  const conversation = useRef<AssistantModel | null>(null);
  return open ? <Dialog {...props} conversation={conversation} /> : null;
}
function Dialog({ onClose, spaces, pages, day, onOpen, conversation }: Props & { conversation: React.RefObject<AssistantModel | null> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState<string | null>(null);
  useLayoutEffect(() => dialog.current!.showModal(), []);
  // Closed first and taken out of the page after, so the browser puts focus back where it was, in a
  // shadow root too.
  const leave = () => {
    dialog.current?.close();
    flushSync(onClose);
  };
  const close = () => {
    leave();
    restoreCaret();
  };
  usePhoneKeyboard(dialog);
  // A click on a source with a key held opens a tab, which is the link's own doing.
  const held = useRef(false);
  const go = (href: string, space?: string) => {
    leave();
    onOpen(space);
    navigate(href);
    // Where the palette was opened from is not where the person is going, so focus goes to the page,
    // which an open drawer kept inert until now. What opens may then take it for itself.
    document.getElementById('page')?.focus({ preventScroll: true });
  };
  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label={asking ? 'Ask Canopy' : 'Search or ask'}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        // The shortcut that opened it closes it.
        if (!opensPalette(e.nativeEvent, apple)) return;
        e.preventDefault();
        close();
      }}
      onClickCapture={(e) => {
        held.current = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {asking ? (
        <div className="palette-frame">
          <div className="palette-head">
            <button type="button" className="icon" aria-label="Back to search" onClick={() => setAsking(false)}>
              <ArrowLeft size={18} aria-hidden />
            </button>
            <h2>
              <Sparkles size={17} aria-hidden /> Ask Canopy
            </h2>
            <Close onClose={close} />
          </div>
          <Suspense fallback={<Loading>Opening the assistant…</Loading>}>
            <AskPanel
              conversation={conversation}
              question={question}
              onAsked={() => setQuestion(null)}
              spaces={spaces.map((s) => s.site.name)}
              onSource={(href) => {
                if (held.current) return false;
                go(href, new URLSearchParams(href.split('?')[1]).get('space') ?? undefined);
                return true;
              }}
            />
          </Suspense>
        </div>
      ) : (
        <Finder
          spaces={spaces}
          pages={pages}
          day={day}
          last={conversation.current?.snapshot.turns.at(-1)?.question}
          onItem={(item) => go(item.href, item.space)}
          onAsk={(text) => {
            setQuestion(text || null);
            setAsking(true);
          }}
          onClose={close}
        />
      )}
    </dialog>
  );
}
function Close({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="icon" aria-label="Close" onClick={onClose}>
      <X size={18} aria-hidden />
    </button>
  );
}

/**
 * Chrome gives a text field its focus back but can leave the selection outside it, and typing then
 * goes nowhere. Focusing the field anew puts the caret back where it was.
 */
function restoreCaret() {
  let field = document.activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
  field.blur();
  field.focus({ preventScroll: true });
}

/** On a phone the dialog fills what the on-screen keyboard leaves, so its foot stays in reach. */
function usePhoneKeyboard(dialog: React.RefObject<HTMLDialogElement | null>) {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const fit = () => dialog.current?.style.setProperty('--palette-height', view.height + 'px');
    fit();
    view.addEventListener('resize', fit);
    return () => view.removeEventListener('resize', fit);
  }, []);
}

/** The calendar answers for at most 100 days at once: these meet, from 100 days ago to 200 ahead. */
const WINDOWS = [-100, 0, 100];
const DAYS = 100;

function useFound(term: string, spaces: Space[], day: string) {
  const searching = term.length >= SHORTEST;
  const within = searching ? spaces : [];
  // Lists are read once and narrowed here, as their own pages do. Documents and messages are asked
  // for by term, once the typing pauses.
  const asked = useSettled(term);
  const mail = useMessageInbox(searching);
  const inbox = useInboxSpace(searching && mail.inbox?.ready ? mail.inbox.slug : null);
  const takes = accepted(asked);
  const documents = useReads(searching && takes.documents ? spaces : [], reads.search({ term: asked, limit: 20 }));
  const messages = useReads(searching && takes.conversations && inbox ? [inbox] : [], reads.searchMessages({ term: asked, limit: 20 }));
  const tasks = useReads(within, reads.listTasks({}));
  const entities = useReads(within, reads.graphEntities({ limit: 500 }));
  const calendar = [
    useReads(within, reads.calendar({ from: addDays(day, WINDOWS[0]!), to: addDays(day, WINDOWS[0]! + DAYS) })),
    useReads(within, reads.calendar({ from: addDays(day, WINDOWS[1]!), to: addDays(day, WINDOWS[1]! + DAYS) })),
    useReads(within, reads.calendar({ from: addDays(day, WINDOWS[2]!), to: addDays(day, WINDOWS[2]! + DAYS) })),
  ];
  // Hits for other words than the ones in the box are not results.
  const current = asked === term;
  const from = <T, R>(rows: Result<T>[], pick: (data: T) => R) =>
    rows.flatMap((r) => (r.data ? [{ slug: r.space.site.slug, name: r.space.site.name, data: pick(r.data) }] : []));
  const found: Found = {
    documents: current ? from(documents, (d) => d.hits) : [],
    conversations: current ? (messages[0]?.data?.hits ?? []) : [],
    tasks: from(tasks, (d) => d),
    entities: from(entities, (d) => d.entities),
    events: spaces.map((space) => ({
      slug: space.site.slug,
      name: space.site.name,
      data: calendar.flatMap((rows) => rows.find((r) => r.space === space)?.data?.events ?? []),
    })),
  };
  const all: [string, Result<unknown>[]][] = [
    ['documents', documents], ['tasks', tasks], ['calendar', calendar.flat()], ['Memory', entities], ['conversations', messages],
  ];
  // A space that refuses a read has nothing here for this person. Anything else is worth saying.
  const failed = all.flatMap(([name, rows]) => (rows.some((r) => r.error && r.error !== REFUSED) ? [name] : []));
  if (mail.error) failed.push('conversations');
  return {
    found,
    failed: [...new Set(failed)],
    unsearched: searching ? leftOut(term, !!inbox) : '',
    retry: () => [...spaces, ...(inbox ? [inbox] : [])].forEach((s) => s.refresh()),
    busy: searching && (!current || all.some(([, rows]) => rows.some((r) => r.loading))),
  };
}
/** The term once it has stood still for a moment. */
function useSettled(term: string) {
  const [settled, set] = useState(term);
  useEffect(() => {
    const timer = setTimeout(() => set(term), 180);
    return () => clearTimeout(timer);
  }, [term]);
  return settled;
}

type FinderProps = {
  spaces: Space[];
  pages: Page[];
  day: string;
  /** The last thing asked, when there is a conversation to go back to. */
  last?: string;
  onItem: (item: Item) => void;
  onAsk: (text: string) => void;
  onClose: () => void;
};
/** A combobox over one listbox: the field keeps focus, and the arrow keys move through every group. */
function Finder({ spaces, pages, day, last, onItem, onAsk, onClose }: FinderProps) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const term = text.trim();
  const { found, failed, unsearched, busy, retry } = useFound(term, spaces, day);
  const groups = groupResults(term, found, pages, day);
  const items = new Map(groups.flatMap((g) => g.items.map((i) => [i.id, i] as const)));
  const ids = [...items.keys(), ASK];
  const active = activeRow(ids, picked, busy);
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  const span = useMemo(() => formatDays(addDays(day, WINDOWS[0]!), addDays(day, WINDOWS[2]! + DAYS - 1)), [day]);
  useEffect(() => input.current?.focus(), []);
  // Only for the arrow keys: a list that moves under the pointer picks another row by itself.
  const byKey = useRef(false);
  useEffect(() => {
    if (picked && byKey.current) list.current?.querySelector('#' + CSS.escape('palette-' + picked))?.scrollIntoView({ block: 'nearest' });
  }, [picked]);
  const nothing = term.length >= SHORTEST && !busy && !count && !failed.length;
  const note =
    term && term.length < SHORTEST
      ? `Type at least ${SHORTEST} letters to search.`
      : [nothing && `Nothing found for “${term}”.`, unsearched].filter(Boolean).join(' ');
  const choose = (id: string | null) => {
    const item = id && items.get(id);
    if (item) onItem(item);
    else if (id === ASK) onAsk(term);
  };
  const option = (id: string, children: ReactNode) => (
    <div
      key={id}
      id={'palette-' + id}
      role="option"
      aria-selected={active === id}
      className={id === ASK ? 'option ask' : 'option'}
      // The field keeps focus, so typing goes on where it was.
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={() => {
        byKey.current = false;
        if (active !== id) setPicked(id);
      }}
      onClick={() => choose(id)}
    >
      {children}
    </div>
  );
  return (
    <div className="palette-frame">
      <div className="palette-head">
        <Search size={19} aria-hidden />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label="Search, or type a question"
          aria-expanded="true"
          aria-controls="palette-results"
          aria-autocomplete="list"
          aria-activedescendant={active ? 'palette-' + active : undefined}
          placeholder="Search, or type a question"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          maxLength={MAX_QUESTION_CHARS}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPicked(null);
          }}
          onKeyDown={(e) => {
            // Enter that confirms an IME candidate, which Safari reports as key code 229.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
            if (step) {
              e.preventDefault();
              byKey.current = true;
              setPicked(moved(ids, active, step));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              choose((apple ? e.metaKey : e.ctrlKey) ? ASK : active);
            }
          }}
        />
        <Close onClose={onClose} />
      </div>
      <div ref={list} id="palette-results" role="listbox" aria-label="Results" className="palette-results">
        {groups.map((group) => (
          <div key={group.key} role="group" aria-labelledby={'palette-group-' + group.key}>
            <div id={'palette-group-' + group.key} role="presentation" className="palette-group">
              <span>{group.label}</span>
              {group.total !== null && group.total > group.items.length && (
                <small>
                  {group.items.length} of {group.total}
                </small>
              )}
              {group.key === 'event' && <small>{span}</small>}
            </div>
            {group.items.map((item) => {
              const Icon = icons[item.kind];
              return option(
                item.id,
                <>
                  <Icon size={18} aria-hidden />
                  <span className="option-text">
                    <span className="option-title">{item.title}</span>
                    {item.detail && <small>{item.detail}</small>}
                  </span>
                  <CornerDownLeft className="enter" size={15} aria-hidden />
                </>,
              );
            })}
          </div>
        ))}
        {/* A listbox holds options only, so this is for the eye and the status below says it. */}
        {note && (
          <div className="palette-note" aria-hidden>
            {note}
          </div>
        )}
        {option(
          ASK,
          <>
            <Sparkles size={18} aria-hidden />
            <span className="option-text">
              <span className="option-title">{term ? <>Ask Canopy: “{term}”</> : last ? 'Back to your conversation' : 'Ask Canopy a question'}</span>
              <small>{term || !last ? 'Answers from the documents you can read' : last}</small>
            </span>
            <kbd aria-hidden>{askKeys.label}</kbd>
          </>,
        )}
      </div>
      {failed.length > 0 && (
        <div className="palette-note failed" role="alert">
          <span>Could not search {new Intl.ListFormat('en').format(failed)} everywhere.</span>
          <button type="button" onClick={retry}>
            Try again
          </button>
        </div>
      )}
      <p className="wa-visually-hidden" role="status">
        {term.length < SHORTEST || nothing ? note : [busy ? 'Searching…' : count === 1 ? '1 result' : count + ' results', note].filter(Boolean).join('. ')}
      </p>
      {busy && <span className="palette-busy" aria-hidden />}
    </div>
  );
}
