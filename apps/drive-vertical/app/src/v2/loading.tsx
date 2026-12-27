import { useEffect, useId, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import '@awesome.me/webawesome/dist/components/skeleton/skeleton.js';
import { useActive, type Space } from './data';
import { useLocation } from './route';
import './loading.css';

/**
 * What stands in for content that is on its way. `spinner` is for a small area or a shape nobody
 * knows yet, `said` only tells a screen reader; the rest are drawn like what is coming, so the page keeps its place when it lands.
 */
export type Shape = 'spinner' | 'line' | 'said' | 'text' | 'bar' | 'fill' | 'rows' | 'table' | 'section' | 'agenda' | 'detail' | 'calendar' | 'folder';

/** A load faster than this shows nothing at all. */
export const DELAY = 180;

// One loader often gives way to the next: the section's code, then its first read, then a read that
// needed the first. Each would wait out the delay again and blink, so one that takes over from a
// loader on screen shows at once.
let onScreen = 0;
let justLeft = false;
let forget: ReturnType<typeof setTimeout>;
export function handOver() {
  justLeft = true;
  clearTimeout(forget);
  forget = setTimeout(() => (justLeft = false), 100);
}
function useShown(counts: boolean) {
  const active = useActive();
  const [shown, show] = useState(() => onScreen > 0 || justLeft);
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(() => show(true), DELAY);
    return () => clearTimeout(timer);
  }, [shown]);
  useLayoutEffect(() => {
    if (!shown || !active || !counts) return;
    onScreen++;
    return () => {
      onScreen--;
      handOver();
    };
  }, [shown, active, counts]);
  return shown;
}

// Several loaders may stand in one region (folders and files, one per row). The first one with a
// label says it, and the rest keep quiet.
const voices: { label: string; id: string }[] = [];
const hearing = new Set<() => void>();
const hear = (notify: () => void) => {
  hearing.add(notify);
  return () => hearing.delete(notify);
};
function useSpeaks(label: string, quiet: boolean) {
  const active = useActive();
  const id = useId();
  useLayoutEffect(() => {
    if (quiet || !active) return;
    const voice = { label, id };
    voices.push(voice);
    hearing.forEach((notify) => notify());
    return () => {
      voices.splice(voices.indexOf(voice), 1);
      hearing.forEach((notify) => notify());
    };
  }, [label, id, quiet, active]);
  return useSyncExternalStore(hear, () => voices.find((v) => v.label === label)?.id === id);
}

const Bone = ({ w, h }: { w?: string; h?: string }) => (
  <wa-skeleton effect="pulse" style={{ width: w, '--bone': h } as Record<string, string>} />
);
// Uneven, so they read as names rather than as a grid.
const WIDTHS = ['46%', '62%', '38%', '54%', '70%', '42%', '58%'];
const width = (i: number) => WIDTHS[i % WIDTHS.length]!;

const table = (rows: number) => (
  <div className="bones-table">
    <div />
    {Array.from({ length: rows }, (_, i) => (
      <div key={i}>
        <Bone w="1.1rem" h="1.1rem" />
        <Bone w={width(i)} />
        <Bone w="3.5rem" />
      </div>
    ))}
  </div>
);
const shapes: Record<Exclude<Shape, 'spinner' | 'line' | 'said'>, (rows: number) => ReactNode> = {
  text: () => <Bone w="9em" />,
  bar: () => <Bone h="2.625rem" />,
  rows: (rows) =>
    Array.from({ length: rows }, (_, i) => (
      <div className="row" key={i}>
        <Bone w="2.2rem" h="2.2rem" />
        <div className="grow">
          <Bone w={width(i)} />
          <Bone w={i % 2 ? '7rem' : '5rem'} />
        </div>
        <Bone w="4rem" />
      </div>
    )),
  fill: () => <Bone h="100%" />,
  table,
  // A heading over its table.
  section: (rows) => (
    <>
      <div className="bones-heading">
        <Bone w="6rem" />
      </div>
      {table(rows)}
    </>
  ),
  // A folder's list, to the pixel: a heading row, then a box to tick, an icon, a name and a date.
  folder: (rows) => (
    <div className="bones-folder">
      <div />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i}>
          <Bone w="18px" h="18px" />
          <Bone w="22px" h="22px" />
          <Bone w={width(i)} />
          <Bone w="3rem" />
        </div>
      ))}
    </div>
  ),
  agenda: (rows) =>
    Array.from({ length: rows }, (_, i) => (
      <div className="bones-event" key={i}>
        <Bone w="2.7rem" />
        <div>
          <Bone w={i % 2 ? '8rem' : '11rem'} />
          <Bone w="6rem" />
        </div>
      </div>
    )),
  detail: (rows) => (
    <>
      <Bone w="min(19rem, 70%)" h="2rem" />
      <Bone w="8rem" />
      <div className="panel">
        {Array.from({ length: rows }, (_, i) => (
          <div className="row" key={i}>
            <Bone w="22%" />
            <div className="grow">
              <Bone w={width(i)} />
            </div>
          </div>
        ))}
      </div>
    </>
  ),
  calendar: () => (
    <div className="bones-calendar">
      {Array.from({ length: 7 }, (_, i) => (
        <div key={i}>
          <Bone w="3.4rem" />
          {i % 3 === 1 && <Bone h="4rem" />}
          {i % 4 === 3 && <Bone h="2.6rem" />}
        </div>
      ))}
    </div>
  ),
};

type Props = {
  /** Said to a screen reader, and shown beside the spinner of a `line` or a labelled `spinner`. */
  children?: string;
  as?: Shape;
  rows?: number;
  /** For one of several that stand for the same content, when another place says it. */
  quiet?: boolean;
};
/** Waits a moment before it shows, and keeps its room meanwhile. */
export function Loading({ children, as = 'spinner', rows = 4, quiet = false }: Props) {
  const label = children ?? 'Loading…';
  const shown = useShown(as !== 'line' && as !== 'said');
  const speaks = useSpeaks(label, quiet);
  // `text` goes inside a line of text.
  const Box = as === 'text' ? 'span' : 'div';
  return (
    <Box className={'loading loading-' + as} data-shown={shown ? '' : undefined}>
      {speaks && (
        <span role="status" className="wa-visually-hidden">
          {shown ? label : ''}
        </span>
      )}
      {as !== 'said' && (
        <Box className="bones" aria-hidden>
          {as === 'spinner' || as === 'line' ? (
            <>
              <wa-spinner />
              <span className={children ? undefined : 'unsaid'}>{label}</span>
            </>
          ) : (
            shapes[as](rows)
          )}
        </Box>
      )}
    </Box>
  );
}

type Waits = { space: Space; loading: boolean };
/**
 * For reads over several spaces. While nothing has come there is the shape of it; once some has,
 * that stays on screen and only a line says who is still to answer.
 */
export function Pending({ of, empty, ...loading }: { of: Waits[]; empty: boolean } & Props) {
  const waiting = of.filter((r) => r.loading);
  if (!waiting.length) return null;
  if (empty) return <Loading {...loading} />;
  const [first, second, ...more] = waiting.map((r) => r.space.site.name);
  return <Loading as="line">{`Still loading ${more.length ? waiting.length + ' spaces' : second ? first + ' and ' + second : first}`}</Loading>;
}

// Each section as it opens: what stands above its content, then the content.
const OPENING: Record<string, [bars: number, shape: Shape, rows?: number]> = {
  inbox: [0, 'rows', 3],
  feeds: [1, 'rows', 4],
  calendar: [2, 'calendar'],
  tasks: [2, 'section', 5],
  documents: [0, 'section', 5],
  memory: [2, 'rows', 5],
  contacts: [2, 'rows', 5],
  flows: [0, 'rows', 3],
  settings: [1, 'rows', 4],
};
/** A section whose code, or whose reader, is not here yet. */
export function SectionLoading({ section }: { section: string }) {
  const { query } = useLocation();
  // The same bones here, while the folder is read and while its list is: one wait to look at, not three.
  if (section === 'documents' && query.has('space') && !query.has('file'))
    return (
      <div className="opening-folder">
        <Loading as="folder" rows={6}>Loading folder…</Loading>
      </div>
    );
  const [bars, shape, rows] = OPENING[section] ?? [0, 'rows', 4];
  if (section === 'my-day')
    return (
      <div className="opening-day">
        <div className="masthead">
          <div className="wrap">
            <Loading as="detail" rows={0}>Opening My Day</Loading>
          </div>
        </div>
        <div className="wrap">
          <Loading as="rows" rows={3}>Opening My Day</Loading>
        </div>
      </div>
    );
  return (
    <div className="opening">
      {Array.from({ length: bars }, (_, i) => (
        <Loading key={i} as="bar">{'Opening ' + section}</Loading>
      ))}
      <Loading as={shape} rows={rows}>{'Opening ' + section}</Loading>
    </div>
  );
}
