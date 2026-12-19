/**
 * A usage line as the platform's model host makes it, for tests that fake a model's answer.
 *
 * The host runs over a fake Workers AI binding, so the line has every field and the pricing of a real
 * one, and a test that hands it on is handing on what production does. Each line gets its own
 * clock tick, so two calls are two lines.
 */
import type { ModelUsageLine } from '@substrat-run/contracts';
import { createModelHost, type ModelAttribution } from '@substrat-run/vertical-host/model';

let tick = 0;
const host = createModelHost({
  env: {},
  now: () => new Date(Date.UTC(2026, 0, 1) + ++tick * 1_000),
  aiBinding: {
    run: async () => ({ response: 'ok', usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }),
  },
});

/** One text call's line, attributed as given. */
export async function modelLine(attribution: ModelAttribution): Promise<ModelUsageLine> {
  return (await host.run({ spec: 'cloudflare:@cf/meta/llama-3.1-8b-instruct', attribution, prompt: 'x' })).line;
}

/** One speech-to-text call's line, attributed as given. */
export async function speechLine(attribution: ModelAttribution): Promise<ModelUsageLine> {
  const speech = createModelHost({
    env: {},
    now: () => new Date(Date.UTC(2026, 0, 1) + ++tick * 1_000),
    aiBinding: { run: async () => ({ text: 'hello', word_count: 1, words: [{ word: 'hello', start: 0, end: 1 }] }) },
  });
  return (await speech.transcribe({ spec: 'cloudflare:@cf/openai/whisper', attribution, audio: new Uint8Array([1, 2, 3, 4]) })).line;
}
