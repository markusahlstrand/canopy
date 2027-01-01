import { connectorCallResponse, connectorCallState } from '@substrat-run/contracts';

/**
 * A connector's state as the platform keeps it between calls. What a call writes is read by the platform's
 * own rules once the call has run: one key too long, or state too large, fails it, and then none of its
 * state is kept, whatever it landed.
 */
export function platformState() {
  const rows = new Map<string, unknown>(), writes = new Map<string, unknown>();
  const state = {
    get: async (key: string) => structuredClone(rows.get(key)),
    put: async (key: string, value: unknown) => {
      writes.set(key, structuredClone(value ?? null));
      if (value === null || value === undefined) rows.delete(key); else rows.set(key, structuredClone(value));
    },
    list: async (prefix = '') => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
  const entries = (of: Map<string, unknown>) => [...of].map(([key, value]) => ({ key, value }));
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = structuredClone(rows);
    writes.clear();
    try {
      const result = await fn();
      const answer = connectorCallResponse.safeParse({ ok: true, result, state: entries(writes), uses: [] });
      if (!answer.success) throw new Error(`connector state writes exceed the call's limits: ${answer.error.issues[0]?.message}`);
      const kept = connectorCallState.safeParse(entries(rows));
      if (!kept.success) throw new Error(`connector state would exceed what one call carries: ${kept.error.issues[0]?.message}`);
      return result;
    } catch (e) {
      rows.clear();
      for (const [key, value] of before) rows.set(key, value);
      throw e;
    }
  };
  return { rows, state, call };
}
