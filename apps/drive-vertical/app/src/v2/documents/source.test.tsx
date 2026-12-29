import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import type { Space } from '../data';
import { SourceNote } from './source';

afterEach(cleanup);
const space = { site: { slug: 'home', name: 'Home' }, client: () => ({}), saved() {}, refresh() {} } as unknown as Space;
const source = { provider: 'canopy.a3doc', connectionId: 'c', account: 'a', folder: '', canUpload: true, boundAt: '2026-10-27T09:00:00.000Z' };

test('a folder of a space that waits for a sign-in says that nothing new arrives', () => {
  render(<SourceNote space={space} info={{ source, signIn: { reason: 'mfa', since: source.boundAt } }} writable={false} />);
  expect(screen.getByRole('status').textContent).toMatch(/Nothing new arrives from .+ until someone signs in/);
  expect(screen.getByText('Sign in')).toBeTruthy();
});
