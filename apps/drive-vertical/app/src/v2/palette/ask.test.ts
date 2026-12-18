import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerOf, type AssistantSnapshot } from '@substrat-run/elements/assistant-model';
import { eventsIn, newConversation, sourceHref } from './ask';

const line = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
const bodyOf = (...chunks: (string | Uint8Array)[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
      c.close();
    },
  });
const rest = (model: ReturnType<typeof newConversation>) =>
  new Promise<AssistantSnapshot>((done) => model.subscribe((s) => s.turns.length && !s.running && done(s)));
afterEach(() => vi.unstubAllGlobals());

describe('reading the assistant stream', () => {
  it('puts together events cut anywhere, and skips keep-alives and events it does not know', async () => {
    const text = line({ t: 'text-delta', pid: 'a', delta: 'Hyran är 300 €', id: 1 }) + ':\n\n' + line({ t: 'from-the-future', id: 2 }) + line({ t: 'turn-finish', reason: 'done', id: 3 });
    const bytes = new TextEncoder().encode(text);
    // One byte at a time, so every cut is tried, the ones inside å and € too.
    const events = [];
    for await (const event of eventsIn(bodyOf(...Array.from(bytes, (b) => Uint8Array.of(b))))) events.push(event);
    expect(events.map((e) => e.t)).toEqual(['text-delta', 'turn-finish']);
    expect(events[0]).toMatchObject({ delta: 'Hyran är 300 €' });
  });

  it('links a source to its file in v2, and nothing else', () => {
    expect(sourceHref('home/f1')).toBe('/v2/documents?space=home&file=f1');
    for (const ref of [null, undefined, '', 'home', '/f1', 'home/']) expect(sourceHref(ref)).toBeNull();
  });
});

describe('a conversation', () => {
  it('asks for a stream, sends what was said before, and links what it read', async () => {
    vi.stubGlobal('location', { origin: 'https://canopy.example' });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(bodyOf(line({ t: 'source', sid: 's1', ref: 'home/f1', title: 'Lease.pdf', id: 1 }), line({ t: 'text-delta', pid: 'a', delta: 'In June.', id: 2 }), line({ t: 'turn-finish', reason: 'done', id: 3 }))));
    vi.stubGlobal('fetch', fetch);
    const model = newConversation();
    model.send('When does the lease end?');
    const [turn] = (await rest(model)).turns;
    expect(answerOf(turn!)).toBe('In June.');
    expect(turn!.citations[0]).toMatchObject({ ref: 'home/f1', url: 'https://canopy.example/v2/documents?space=home&file=f1' });
    model.send('And the notice?');
    await rest(model);
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe('/api/assistant');
    expect(new Headers(init.headers).get('accept')).toBe('text/event-stream');
    expect(JSON.parse(init.body as string).messages).toEqual([
      { role: 'user', content: 'When does the lease end?' }, { role: 'assistant', content: 'In June.' }, { role: 'user', content: 'And the notice?' },
    ]);
  });

  it('says what the server said when it refuses, and can be asked again', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ detail: 'The assistant is not available on this install.' }, { status: 503 }));
    const model = newConversation();
    model.send('Hello?');
    expect((await rest(model)).turns[0]).toMatchObject({ status: 'failed', failure: { code: 'unavailable', message: 'The assistant is not available on this install.' } });
    expect(model.retry()).toBe(true);
  });

  it('keeps what arrived when the connection is cut in the middle of an event', async () => {
    const next = line({ t: 'text-delta', pid: 'a', delta: ' And then', id: 2 });
    vi.stubGlobal('fetch', async () => new Response(bodyOf(line({ t: 'text-delta', pid: 'a', delta: 'In June.', id: 1 }), next.slice(0, 30))));
    const model = newConversation();
    model.send('When?');
    const [turn] = (await rest(model)).turns;
    expect(turn).toMatchObject({ status: 'ended-early', failure: null });
    expect(answerOf(turn!)).toBe('In June.');
    expect(model.retry()).toBe(true);
  });

  it('closes the connection when it is stopped', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise((_, fail) => signal!.addEventListener('abort', () => fail(signal!.reason)));
    });
    const model = newConversation();
    model.send('Anything');
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(model.snapshot.canStop).toBe(true);
    model.stop();
    expect(signal!.aborted).toBe(true);
    expect(model.snapshot.turns[0]!.status).toBe('stopped');
  });
});
