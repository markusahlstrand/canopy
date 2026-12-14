/**
 * What kind of shop sells a thing (`spec/projects.ts`): the one vocabulary a shopping item's
 * `storeType` and a store's `types` are written in. Its own module so the task shapes
 * (`spec/scheduling.ts`) and the project shapes can both name it.
 */
import { z } from '@substrat-run/contracts';

/** What kind of shop sells a thing. `other` is a type too: "somewhere else", chosen on purpose. */
export const STORE_TYPES = ['groceries', 'diy', 'paint', 'electrical', 'garden', 'furniture', 'sport', 'pharmacy', 'other'] as const;
export type StoreType = (typeof STORE_TYPES)[number];

/** What each type is called, in English and Swedish. */
export const STORE_TYPE_NAMES: Record<StoreType, { en: string; sv: string }> = {
  groceries: { en: 'Groceries', sv: 'Livsmedel' },
  diy: { en: 'DIY & hardware', sv: 'Byggvaruhus' },
  paint: { en: 'Paint', sv: 'Färg' },
  electrical: { en: 'Electrical', sv: 'El' },
  garden: { en: 'Garden', sv: 'Trädgård' },
  furniture: { en: 'Furniture & home', sv: 'Möbler & inredning' },
  sport: { en: 'Sport', sv: 'Sport' },
  pharmacy: { en: 'Pharmacy', sv: 'Apotek' },
  other: { en: 'Other', sv: 'Annat' },
};

export const storeType = z.enum(STORE_TYPES);
