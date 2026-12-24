import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, Search, X, ZoomIn, ZoomOut } from 'lucide-react';
// The older build of the library, for the browsers of some years back. Its order matters: the viewer looks for the first.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { EventBus, FindState, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { useActive } from '../../data';
import { Loading } from '../../ui';
import { quoteTries } from '../quote';
import type { ViewerProps } from './types';
import './pdf.css';

/** The library's own files (worker, fonts, decoders), copied there by the build: see vite.config.ts. */
const FILES = `/pdfjs/${pdfjs.version}/`;
/** What a phone can hold in one canvas; above it a page is drawn coarser rather than not at all. */
const FINGER = 5 * 2 ** 20;

type Password = { wrong: boolean; answer: (password: string) => void };
type Pages = { page: number; of: number; scale: number; fits: boolean };
type Found = { state: number; current: number; total: number };
type Shown = { view: PDFViewer; bus: EventBus; /** Finds a quote and goes to it, now or once the pages are here. */ look: (quote?: string) => void };

function reason(error: unknown) {
  const name = (error as { name?: string })?.name;
  if (name === 'InvalidPDFException') return 'This file is damaged, or is not a PDF.';
  if (name === 'ResponseException' && (error as { missing?: boolean }).missing) return 'The file could not be found.';
  return 'The PDF could not be opened.';
}

/** Two fingers, or a pinch on a trackpad (which arrives as the wheel with Ctrl). */
function pinch(box: HTMLElement, view: PDFViewer, signal: AbortSignal) {
  const by = (factor: number, x: number, y: number) => view.updateScale({ scaleFactor: factor, origin: [x, y], drawingDelay: 300 });
  let gap = 0;
  let turned = 1;
  const between = (touches: TouchList) => Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY);
  const quiet = { signal, passive: false };
  box.addEventListener('touchstart', (e) => void (gap = e.touches.length === 2 ? between(e.touches) : 0), { signal, passive: true });
  box.addEventListener('touchend', () => void (gap = 0), { signal });
  box.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length !== 2 || !gap) return;
      e.preventDefault();
      const now = between(e.touches);
      // The scale is kept to a hundredth, so a very small step would be lost.
      if (Math.abs(now / gap - 1) < 0.03) return;
      by(now / gap, (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2, (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2);
      gap = now;
    },
    quiet,
  );
  box.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      turned *= Math.exp(-Math.max(-30, Math.min(30, e.deltaY)) / 100);
      if (Math.abs(turned - 1) < 0.03) return;
      by(turned, e.clientX, e.clientY);
      turned = 1;
    },
    quiet,
  );
}

export default function PdfDocument({ file, url, mark }: ViewerProps) {
  const active = useActive();
  const [opened, open] = useState(active);
  if (active && !opened) open(true);
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const shown = useRef<Shown>(null);
  const [drawn, setDrawn] = useState(false);
  const [pages, setPages] = useState<Pages>({ page: 1, of: 0, scale: 1, fits: true });
  const [error, fail] = useState('');
  const [retry, again] = useState(0);
  const [password, ask] = useState<Password>();
  const [found, setFound] = useState<Found>();
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!opened) return;
    const gone = new AbortController();
    const container = box.current!;
    const port = new Worker(FILES + 'pdf.worker.min.js', { type: 'module' });
    const worker = new pdfjs.PDFWorker({ port: port as never }); // Its types say null and nothing else.
    const bus = new EventBus();
    const links = new PDFLinkService({ eventBus: bus, externalLinkTarget: 2, externalLinkRel: 'noopener noreferrer', ignoreDestinationZoom: true });
    const find = new PDFFindController({ linkService: links, eventBus: bus });
    const view = new PDFViewer({
      container,
      viewer: inner.current!,
      eventBus: bus,
      linkService: links,
      findController: find,
      annotationMode: pdfjs.AnnotationMode.ENABLE,
      annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
      removePageBorders: true,
      ...(matchMedia('(pointer: coarse)').matches && { maxCanvasPixels: FINGER }),
    });
    links.setViewer(view);
    const live = <T,>(then: (value: T) => void) => (value: T) => void (gone.signal.aborted || then(value));

    // Fits the width it has, also as that changes, until the person picks a size. Out of sight there is no width.
    let sized = false;
    const fit = () => {
      if (!container.clientWidth || !view.pagesCount) return;
      const first = !sized;
      if (first || Number.isNaN(Number(view.currentScaleValue))) view.currentScaleValue = 'auto';
      sized = true;
      if (first && tries.length) seek();
    };
    const resized = new ResizeObserver(() => requestAnimationFrame(live(fit)));
    resized.observe(container);

    let tries: string[] = [];
    let seeking = '';
    const seek = () => {
      seeking = tries.shift() ?? '';
      if (seeking) bus.dispatch('find', { source: null, type: '', query: seeking, caseSensitive: false, entireWord: false, highlightAll: false, findPrevious: false, matchDiacritics: false });
    };

    shown.current = {
      view,
      bus,
      look: (quote) => {
        tries = quote && quote.trim().length > 2 ? quoteTries(quote) : [];
        if (sized && tries.length) seek();
      },
    };

    bus.on('pagesinit', live(fit));
    bus.on('pagerendered', live(() => setDrawn(true)));
    const tell = live(() => setPages({ page: view.currentPageNumber, of: view.pagesCount, scale: view.currentScale, fits: Number.isNaN(Number(view.currentScaleValue)) }));
    bus.on('pagesinit', tell);
    bus.on('pagechanging', () => tell(undefined));
    bus.on('scalechanging', () => queueMicrotask(() => tell(undefined)));
    bus.on('updatefindmatchescount', live(({ matchesCount: m }: { matchesCount: Omit<Found, 'state'> }) => setFound((f) => ({ state: f?.state ?? FindState.FOUND, ...m }))));
    bus.on(
      'updatefindcontrolstate',
      live(({ state, rawQuery, matchesCount: m }: { state: number; rawQuery: string | null; matchesCount: Omit<Found, 'state'> }) => {
        if (state === FindState.NOT_FOUND && seeking && rawQuery === seeking) return seek();
        setFound({ state, ...m });
      }),
    );
    pinch(container, view, gone.signal);

    const trouble = live((e: unknown) => {
      ask(undefined);
      fail(reason(e));
    });
    port.addEventListener('error', trouble);
    const task = pdfjs.getDocument({
      url,
      worker,
      cMapUrl: FILES + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: FILES + 'standard_fonts/',
      wasmUrl: FILES + 'wasm/',
      iccUrl: FILES + 'iccs/',
    });
    task.onPassword = (answer: (password: string) => void, why: number) => {
      if (!gone.signal.aborted) ask({ wrong: why === pdfjs.PasswordResponses.INCORRECT_PASSWORD, answer });
    };
    task.promise.then(
      live((pdf: pdfjs.PDFDocumentProxy) => {
        ask(undefined);
        view.setDocument(pdf);
        links.setDocument(pdf);
      }),
      trouble,
    );
    return () => {
      gone.abort();
      resized.disconnect();
      shown.current = null;
      // Its types leave out that nothing is a document too.
      view.setDocument(null as never);
      links.setDocument(null);
      void task.destroy().finally(() => {
        worker.destroy();
        port.terminate();
      });
      setDrawn(false);
      setFound(undefined);
    };
  }, [opened, url, retry]);
  // The quote may be known only after the document is: it is looked for then, and nothing is read again.
  useEffect(() => shown.current?.look(mark), [opened, url, retry, mark]);

  const zoom = (steps: number) => shown.current?.view.updateScale({ steps });
  const fitAgain = () => {
    if (shown.current) shown.current.view.currentScaleValue = 'auto';
  };
  const keys = (e: KeyboardEvent) => {
    const command = e.metaKey || e.ctrlKey;
    if (command && !e.altKey && e.key.toLowerCase() === 'f') setSearching(true);
    else if (command || e.altKey || e.target !== box.current) return;
    else if (e.key === '+' || e.key === '=') zoom(1);
    else if (e.key === '-') zoom(-1);
    else if (e.key === '0') fitAgain();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  if (error)
    return (
      <p role="alert">
        {error}{' '}
        <wa-button
          size="small"
          onClick={() => {
            fail('');
            again(retry + 1);
          }}
        >
          Try again
        </wa-button>{' '}
        <a href={url} target="_blank" rel="noreferrer">
          Open it in a new tab
        </a>
      </p>
    );
  return (
    <div className="viewer pdf" onKeyDown={keys} aria-busy={!drawn && !password}>
      <div className="pdf-bar" role="toolbar" aria-label="PDF">
        <PageField pages={pages} go={(n) => shown.current && (shown.current.view.currentPageNumber = n)} />
        <span className="pdf-size">
          <button type="button" className="icon-button" aria-label="Zoom out" title="Zoom out" disabled={!pages.of} onClick={() => zoom(-1)}>
            <ZoomOut size={18} aria-hidden />
          </button>
          <button type="button" className="pdf-fit" aria-label={`${Math.round(pages.scale * 100)}%, fit to the width`} title="Fit to the width" aria-pressed={pages.fits} disabled={!pages.of} onClick={fitAgain}>
            {pages.of ? Math.round(pages.scale * 100) + '%' : ''}
          </button>
          <button type="button" className="icon-button" aria-label="Zoom in" title="Zoom in" disabled={!pages.of} onClick={() => zoom(1)}>
            <ZoomIn size={18} aria-hidden />
          </button>
        </span>
        <button type="button" className="icon-button" aria-label="Find in the document" title="Find in the document" aria-pressed={searching} disabled={!pages.of} onClick={() => setSearching(!searching)}>
          <Search size={18} aria-hidden />
        </button>
      </div>
      {searching && (
        <Find
          found={found}
          ask={(query, again, back) =>
            shown.current?.bus.dispatch('find', { source: null, type: again ? 'again' : '', query, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: back, matchDiacritics: false })
          }
          close={() => {
            shown.current?.bus.dispatch('findbarclose', { source: null });
            setSearching(false);
            box.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <div className="pdf-desk">
        <div className="pdf-scroll" ref={box} tabIndex={0} role="region" aria-label={file.name}>
          <div className="pdfViewer" ref={inner} />
        </div>
        {password ? <Locked {...password} /> : !drawn && <div className="pdf-wait"><Loading as="fill">Loading PDF…</Loading></div>}
      </div>
    </div>
  );
}

function PageField({ pages, go }: { pages: Pages; go: (page: number) => void }) {
  const [typed, type] = useState<string>();
  const settle = () => {
    const page = Math.round(Number(typed));
    if (typed && page) go(Math.max(1, Math.min(pages.of, page)));
    type(undefined);
  };
  return (
    <label className="pdf-pages">
      <span className="sr-only">Page</span>
      <input
        inputMode="numeric"
        role="spinbutton"
        aria-valuenow={pages.page}
        aria-valuemin={1}
        aria-valuemax={pages.of || undefined}
        size={Math.max(2, String(pages.of).length)}
        disabled={!pages.of}
        value={typed ?? (pages.of ? pages.page : '')}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => type(e.currentTarget.value.replace(/\D/g, ''))}
        onBlur={settle}
        onKeyDown={(e) => {
          if (e.key === 'Enter') settle();
          else if (e.key === 'Escape' && typed !== undefined) type(undefined);
          else if (e.key === 'ArrowDown') go(Math.min(pages.of, pages.page + 1));
          else if (e.key === 'ArrowUp') go(Math.max(1, pages.page - 1));
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      <span>of {pages.of || '…'}</span>
    </label>
  );
}

function Find({ found, ask, close }: { found?: Found; ask: (query: string, again: boolean, back: boolean) => void; close: () => void }) {
  const [query, setQuery] = useState('');
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  const said = !query
    ? ''
    : found?.state === FindState.NOT_FOUND
      ? 'Not found'
      : found?.total
        ? `${found.current} of ${found.total}`
        : '';
  return (
    <search className="pdf-find">
      <input
        ref={field}
        type="search"
        aria-label="Find in the document"
        placeholder="Find in the document"
        value={query}
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          ask(e.currentTarget.value, false, false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && query) ask(query, true, e.shiftKey);
          else if (e.key === 'Escape') close();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      <span role="status">{said}</span>
      <button type="button" className="icon-button" aria-label="Previous match" title="Previous match" disabled={!query} onClick={() => ask(query, true, true)}>
        <ChevronUp size={18} aria-hidden />
      </button>
      <button type="button" className="icon-button" aria-label="Next match" title="Next match" disabled={!query} onClick={() => ask(query, true, false)}>
        <ChevronDown size={18} aria-hidden />
      </button>
      <button type="button" className="icon-button" aria-label="Close find" title="Close find" onClick={close}>
        <X size={18} aria-hidden />
      </button>
    </search>
  );
}

/** The password opens the file here, in the browser. It is neither sent nor kept. */
function Locked({ wrong, answer }: Password) {
  const [value, set] = useState('');
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (value) answer(value);
  };
  return (
    <form className="pdf-locked" onSubmit={send}>
      <label>
        This PDF is locked with a password
        <input type="password" autoComplete="off" value={value} onChange={(e) => set(e.currentTarget.value)} />
      </label>
      {wrong && <span role="alert">That password did not open it.</span>}
      <wa-button type="submit" variant="brand" size="small">
        Open
      </wa-button>
    </form>
  );
}
