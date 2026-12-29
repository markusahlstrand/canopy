import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mountForgetCached } from './forget-cached-route';

describe('emptying what the browser keeps of Canopy (#514)', () => {
  const app = new Hono();
  mountForgetCached(app);
  it('tells the browser to empty its cache for this site, and says nothing else', async () => {
    const res = await app.request('https://drive.example/api/forget-cached', { method: 'POST', headers: { 'x-canopy-forget': '1' } });
    expect([res.status, res.headers.get('clear-site-data'), await res.text()]).toEqual([204, '"cache"', '']);
  });
  it('only when the app asks', async () => {
    const res = await app.request('https://drive.example/api/forget-cached', { method: 'POST' });
    expect([res.status, res.headers.get('clear-site-data')]).toEqual([400, null]);
  });
});
