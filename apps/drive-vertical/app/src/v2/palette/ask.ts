import { AssistantModel, type AssistantEvent, type AssistantSource } from '@substrat-run/elements/assistant-model';
import { readAssistantStreamEvent } from '@substrat-run/contracts/assistant-stream';
import { historyWindow, MAX_ANSWER_CHARS } from '../../../../src/assistant-contract';
import { holdReload } from '../../updated';

/** A file in an answer's sources, as the address v2 opens it at. `ref` is `space/file`. */
export function sourceHref(ref: string | null | undefined): string | null {
  const cut = ref?.indexOf('/') ?? -1;
  if (!ref || cut < 1 || cut === ref.length - 1) return null;
  return '/v2/documents?' + new URLSearchParams({ space: ref.slice(0, cut), file: ref.slice(cut + 1) });
}

/**
 * The events in a `text/event-stream` body. The connection's keep-alive comments are skipped, and so
 * is an event the connection was cut in: only a blank line completes one.
 */
export async function* eventsIn(body: ReadableStream<Uint8Array>): AsyncGenerator<AssistantEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      rest += decoder.decode(value, { stream: true });
      const parts = rest.split('\n\n');
      rest = parts.pop()!;
      for (const part of parts) {
        const data = part.split('\n').flatMap((line) => (line.startsWith('data:') ? [line.slice(5)] : [])).join('\n');
        if (!data) continue;
        const read = readAssistantStreamEvent(JSON.parse(data));
        // A newer server may say more than this page knows.
        if (read.known) yield read.event;
      }
    }
  } finally {
    // Whoever stopped reading closes the connection, and that is what ends the run on the server.
    void reader.cancel().catch(() => {});
  }
}

/**
 * The assistant v1 asks, over the same route, as a stream. The whole conversation rides each
 * question, because the worker keeps none of it.
 */
export const canopyAssistant: AssistantSource = {
  async *send(asked, options) {
    // The answer goes on with the palette closed, and a reload would end it.
    const letGo = holdReload();
    try {
      yield* answer(asked, options);
    } finally {
      letGo();
    }
  },
  // Aborting the request above closes the connection, and the worker then aborts the model's run.
  cancel: async () => {},
};
const answer: AssistantSource['send'] = async function* ({ text, history }, { signal }) {
  const turns = [...history.map((h) => ({ role: h.role, content: h.text.slice(0, MAX_ANSWER_CHARS) })), { role: 'user' as const, content: text }];
  // boundary-lint-allow R14 — the assistant is a host route, not a model operation, so the generated client
  // has no call for it; its answer is an event stream, read while it arrives.
  const response = await fetch('/api/assistant', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ messages: historyWindow(turns) }),
    signal,
  });
  // boundary-lint-end R14
  if (!response.ok || !response.body) {
    const problem = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    const message = response.status === 401 ? 'Sign in again in another tab, then try again.' : typeof problem?.detail === 'string' ? problem.detail : '';
    throw Object.assign(new Error(message), { status: response.status });
  }
  for await (const event of eventsIn(response.body)) {
    const href = event.t === 'source' ? sourceHref(event.ref) : null;
    // A real link, so it can be opened in a tab of its own.
    yield event.t === 'source' && href ? { ...event, url: new URL(href, location.origin).href } : event;
  }
};
export const newConversation = () => new AssistantModel({ source: canopyAssistant });
