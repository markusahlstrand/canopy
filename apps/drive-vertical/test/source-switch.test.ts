import { expect, it } from 'vitest';
import { SOURCE_ITEM_PRESIGN_PATH, SOURCE_UPLOAD_RELAY_PREFIX } from '@substrat-run/contracts';
import { switchAwareFetch } from '../src/source-switch.js';

const answering = (res: Response): typeof fetch => async () => res.clone();
const at = (path: string) => `https://platform.example${path}`;

it('makes a bare 404 on an upload route a not_found problem: the switch is off', async () => {
  const res = await switchAwareFetch(answering(new Response('Not Found', { status: 404 })))(at(`${SOURCE_UPLOAD_RELAY_PREFIX}start`));
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ code: 'not_found' });
});

it('leaves the platform’s own 404, any other answer, and other routes as they are', async () => {
  const own = new Response(JSON.stringify({ code: 'not_found', reason: 'source_upload_refused' }), { status: 404 });
  expect(await (await switchAwareFetch(answering(own))(at(`${SOURCE_UPLOAD_RELAY_PREFIX}parts`))).json()).toMatchObject({ reason: 'source_upload_refused' });
  expect((await switchAwareFetch(answering(new Response('{}', { status: 503 })))(at(`${SOURCE_UPLOAD_RELAY_PREFIX}start`))).status).toBe(503);
  expect(await (await switchAwareFetch(answering(new Response('Not Found', { status: 404 })))(at('/internal/connections/bindings'))).text()).toBe('Not Found');
});

it('says so for the link a file is opened with as well', async () => {
  const res = await switchAwareFetch(answering(new Response('Not Found', { status: 404 })))(at(SOURCE_ITEM_PRESIGN_PATH));
  expect(await res.json()).toMatchObject({ code: 'not_found' });
});
