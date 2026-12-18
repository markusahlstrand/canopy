import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FactForm } from './fact-form';

afterEach(cleanup);

it('filters by subject, keeps a failed draft and clears an incompatible target', () => {
  const save = vi.fn();
  const entities = [{ id: 'p', type: 'Person' as const, name: 'Ena Brook', status: 'accepted' as const }];
  const form = (busy: boolean) => <FactForm entities={entities} save={save} cancel={vi.fn()} busy={busy} />;
  const { rerender } = render(form(false));
  const change = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('About', 'document');
  expect(screen.queryByText('works for')).toBeNull();
  change('About', 'p');
  change('Relation', 'worksFor');
  expect(screen.getByLabelText('Related to').textContent).not.toContain('New place');
  change('Related to', '+Organization');
  change('Organization name', 'Reed Lab');
  fireEvent.click(screen.getByText('Add fact'));
  expect(save).toHaveBeenCalledWith({
    subject: { kind: 'existing', id: 'p' },
    predicate: 'worksFor',
    object: { kind: 'new', type: 'Organization', name: 'Reed Lab' },
    validTime: null,
  });
  rerender(form(true));
  rerender(form(false));
  expect(screen.getByDisplayValue('Reed Lab')).toBeTruthy();
  change('Relation', 'email');
  fireEvent.click(screen.getByText('Add fact'));
  expect(save).toHaveBeenCalledTimes(1);
  change('Value', 'ena@example.org');
  fireEvent.click(screen.getByText('Add fact'));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({ object: { kind: 'value', value: 'ena@example.org' } }),
  );
});
