import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportUsage } from './model-usage';

const line = { call: 1 } as never;
afterEach(() => vi.restoreAllMocks());

describe('reportUsage', () => {
  it('tries again after a failure, sending the same line each time', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error('scope restarting')).mockResolvedValue({ recorded: true });
    await reportUsage({ invoke }, line, [0, 0]);
    expect(invoke.mock.calls).toEqual([['drive/record-model-usage', { line }], ['drive/record-model-usage', { line }]]);
  });

  it('logs the line and carries on when every try fails, never throwing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invoke = vi.fn().mockRejectedValue(new Error('down'));
    await expect(reportUsage({ invoke }, line, [0, 0])).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(logged).toHaveBeenCalledWith('drive.model-usage.unreported', { error: 'down', line });
  });
});
