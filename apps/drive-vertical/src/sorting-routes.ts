import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { SpaceCategory } from './space-settings.js';
import { ALIKE, everyFile, sameCategory, suggestionKey, unfitted, type SortScope, type Suggested } from './sorting.js';

/** The fields of a kernel `JobRun` the suggestions read. */
interface SuggestRun { status: string; cursor: unknown; endedAt: string | null }

export interface SortingAccess {
  /** The space, as its owner who is asking. */
  scope: SortScope;
  /** Null when documents can be sorted here; otherwise why not, in words for the person who asked. */
  unavailable(): Promise<string | null>;
  categories(): Promise<readonly SpaceCategory[]>;
  refused(): Promise<readonly string[]>;
  /** Start sorting the whole space, or join the run that is. */
  sort(): Promise<void>;
  /** The space is being sorted now, so what fits nowhere is not known yet. */
  sorting(): Promise<boolean>;
  /** The latest run that looked for categories under this key. */
  suggested(key: string): Promise<SuggestRun | undefined>;
  suggest(key: string): Promise<void>;
  now(): number;
}

export interface CategorySuggestion {
  name: string;
  hint: string;
  /** How many documents it would hold, and what a few of them are called. */
  count: number;
  examples: string[];
}
export interface CategorySuggestions {
  suggestions: CategorySuggestion[];
  /** Still being worked out: ask again in a while. */
  looking: boolean;
}

const AGAIN_MS = 24 * 60 * 60_000;

/** Sorting a space again, and the categories it could use. For its owners: `resolve` refuses everyone else. */
export function mountSorting<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<SortingAccess>) {
  app.post('/api/sort', async (c) => {
    const access = await resolve(c);
    const why = await access.unavailable();
    if (why) throw new HTTPException(409, { message: why });
    if (!(await access.categories()).length) throw new HTTPException(409, { message: 'There are no categories to sort into yet.' });
    await access.sort();
    return c.json({ ok: true }, 202);
  });

  // A POST, since the first to ask about these documents sets a model to work.
  app.post('/api/category-suggestions', async (c) => {
    const access = await resolve(c);
    const answer = (suggestions: CategorySuggestion[], looking = false) => c.json({ suggestions, looking } satisfies CategorySuggestions);
    if (await access.unavailable()) return answer([]);
    if (await access.sorting()) return answer([], true);
    const [all, categories, refused] = await Promise.all([everyFile(access.scope), access.categories(), access.refused()]);
    const files = unfitted(all);
    if (files.length < ALIKE) return answer([]);
    const key = await suggestionKey(files, categories);
    const run = await access.suggested(key);
    if (!run || (run.status === 'failed' && access.now() - Date.parse(run.endedAt ?? '') > AGAIN_MS)) {
      await access.suggest(key);
      return answer([], true);
    }
    if (run.status === 'running') return answer([], true);
    // Named from what this person can see, never from the run's record.
    const names = new Map(files.map((f) => [f.id, f.name]));
    const found = (run.cursor as { suggestions?: Suggested[] } | null)?.suggestions ?? [];
    return answer(found
      .filter((s) => ![...categories.map((one) => one.name), ...refused].some((name) => sameCategory(name, s.name)))
      .map(({ name, hint, files: ids }) => {
        const held = ids.flatMap((id) => names.get(id) ?? []);
        return { name, hint, count: held.length, examples: held.slice(0, 3) };
      })
      .filter((s) => s.count >= ALIKE));
  });
}
