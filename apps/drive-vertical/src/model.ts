/**
 * Where Substrat looks for this vertical's model (D-76): `substrat surface` and the
 * platform build re-emit `model.json` from the single `emitModel(...)` export of
 * `src/model.ts`, and refuse a release whose `model.json` has nothing emitting it.
 *
 * A re-export, not a second declaration — the entities belong to
 * `@canopy/scope-drive`, exactly like `src/provision.ts` re-exports its
 * permissions. `scripts/emit-model.mjs` (the `lint:model` gate) renders the same
 * object, so both emitters produce the same bytes.
 *
 * Keep this to ONE model-shaped export: the platform refuses a module exporting
 * more or fewer than one.
 */
export { driveModel } from '@canopy/scope-drive/spec/model';
