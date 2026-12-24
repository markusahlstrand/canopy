import type { SpaceView, ViewKey } from '../../../../src/space-settings';
import { labelOf, MISSING, VIEW_KEY_LABEL } from '../../space-views';

/** What a level of a view goes by. What v1 calls a label is a tag here. */
export const LEVEL_NAME: Record<ViewKey, string> = { ...VIEW_KEY_LABEL, label: 'Tag' };
export const levelsOf = ({ groupBy }: Pick<SpaceView, 'groupBy'>) =>
  groupBy.map((key, i) => (i ? LEVEL_NAME[key].toLowerCase() : LEVEL_NAME[key])).join(', then ');
export const valueName = (key: ViewKey, value: string, names: ReadonlyMap<string, string>) =>
  key === 'label' && value === MISSING ? 'No tags' : labelOf(key, value, names);
