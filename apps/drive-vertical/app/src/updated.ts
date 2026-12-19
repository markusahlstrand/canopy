/**
 * A tab left open across a deploy asks for page code that is no longer there, and is answered with
 * index.html. Reloading gets the new version, but never by itself over something typed or a write on
 * its way. No imports: this must be there when nothing else could be fetched.
 */
export type Found = 'reloading' | 'updated' | 'failed' | 'offline';

/** For code that could not be fetched, as opposed to code that ran and threw. */
export class CodeMissing extends Error {}
const unfetched = new WeakSet<object>();
export const isMissing = (error: unknown) =>
  error instanceof CodeMissing || (typeof error === 'object' && !!error && unfetched.has(error));
/** A dynamic import whose failure can be told apart. */
export const fetched =
  <T>(load: () => Promise<T>) =>
  () =>
    load().catch((cause: unknown) => {
      throw new CodeMissing('This part of Canopy could not be loaded', { cause });
    });

const scripts = (page: Document) =>
  Array.from(page.querySelectorAll('script[type="module"][src]'), (s) => s.getAttribute('src')!);
let opened: string[] = [];
let sending = 0;
const typed = new Set<Element>();

/** Text in a field the person has typed in. A search box holds nothing that would be missed. */
const holdsText = () =>
  [...typed].some((field) => {
    if (!field.isConnected) return false;
    const value = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent;
    return !!value?.trim();
  });
const NOT_TEXT = ['search', 'checkbox', 'radio', 'range', 'color', 'file'];

function onInput(event: Event) {
  const field = event.composedPath()[0];
  if (!(field instanceof HTMLElement) || field.getAttribute('role') === 'combobox') return;
  if (field instanceof HTMLInputElement ? !NOT_TEXT.includes(field.type) : field instanceof HTMLTextAreaElement || field.isContentEditable)
    typed.add(field);
}

/** Called once, before any of the app runs. */
export function watchPage() {
  opened = scripts(document);
  addEventListener('input', onInput, true);
  addEventListener('vite:preloadError', (event) => {
    const cause = (event as Event & { payload?: unknown }).payload;
    if (typeof cause === 'object' && cause) unfetched.add(cause);
  });
  // Every write the app makes, whether or not the screen that made it kept track.
  const send = window.fetch;
  window.fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = input instanceof Request ? input.url : String(input);
    // Reads are sent as a POST.
    if (method === 'GET' || method === 'HEAD' || /\/api\/reads(\?|$)/.test(url)) return send.call(window, input, init);
    sending++;
    try {
      return await send.call(window, input, init);
    } finally {
      sending--;
    }
  };
}

let holds = 0;
/** For work a reload would cut short that nothing on screen marks. Returns how to let go. */
export function holdReload() {
  holds++;
  let held = true;
  return () => {
    if (held) holds--;
    held = false;
  };
}
/** `data-holds-reload` marks what a reload would take away, such as an offer of Undo. Out of sight, it holds nothing. */
const holdsOnScreen = () =>
  Array.from(document.querySelectorAll('[data-holds-reload]')).some((marked) => marked.getClientRects().length);

/** The app's drafts and pending writes all register a leave warning, so ask them as the browser would. */
const nothingToLose = () =>
  !sending &&
  !holds &&
  !holdsText() &&
  !holdsOnScreen() &&
  window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/** Whether Canopy, as served now, is another version than the one running; `newer` says which. */
async function published(): Promise<{ newer: string } | 'same' | 'unreachable'> {
  if (!navigator.onLine) return 'unreachable';
  try {
    const response = await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) return 'unreachable';
    const latest = scripts(new DOMParser().parseFromString(await response.text(), 'text/html'));
    return latest.some((src) => !opened.includes(src)) ? { newer: latest.join(' ') } : 'same';
  } catch {
    return 'unreachable';
  }
}

const RELOADED = 'canopy.page.reloaded';
let leaving = false;
/** Once for each newer version in a tab, so one that still cannot load does not go round and round. */
function reloadByItself(version: string) {
  if (leaving) return true;
  if (!nothingToLose()) return false;
  try {
    const before = JSON.parse(sessionStorage.getItem(RELOADED) ?? '[]') as string[];
    if (before.includes(version)) return false;
    sessionStorage.setItem(RELOADED, JSON.stringify([...before, version]));
  } catch {
    return false;
  }
  leaving = true;
  location.reload();
  return true;
}

/**
 * What to do about code that could not be fetched. `auto`: it may reload without being asked.
 * `wanted`: whether what asked is still on screen once the answer has come; if not, nothing is done.
 */
export async function recover(auto: boolean, wanted = () => true): Promise<Found | undefined> {
  const found = await published();
  if (!wanted()) return undefined;
  if (found === 'unreachable') return 'offline';
  if (found === 'same') return 'failed';
  return auto && reloadByItself(found.newer) ? 'reloading' : 'updated';
}

/** The person asked. Offline, a reload would swap the open tab for the browser's error page, so it stays. */
export async function reload() {
  if ((await published()) !== 'unreachable') location.reload();
}

/** When the app itself could not be fetched or started: plain elements, since no styles may have come. */
export async function stopped() {
  const found = await recover(true);
  if (found === 'reloading') return;
  const main = document.createElement('main');
  main.setAttribute('role', 'alert');
  main.style.cssText = 'padding:4rem 1.5rem;text-align:center;font-family:system-ui,sans-serif';
  const said = document.createElement('p');
  said.textContent =
    found === 'offline'
      ? 'Could not reach Canopy. Check your connection.'
      : found === 'updated'
        ? 'Canopy has been updated.'
        : 'Canopy could not be loaded.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = found === 'updated' ? 'Reload' : 'Try again';
  button.onclick = () => void reload();
  main.append(said, button);
  document.getElementById('root')!.replaceChildren(main);
}
