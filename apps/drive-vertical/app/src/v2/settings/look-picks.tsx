import { SPACE_COLORS, SPACE_ICONS } from '../../../../src/space-settings';
import { SPACE_GLYPHS } from './space-icon';

const COLOR_NAMES: Record<string, string> = {
  '#3b82f6': 'Blue', '#10b981': 'Green', '#f59e0b': 'Amber', '#ef4444': 'Red', '#8b5cf6': 'Violet', '#64748b': 'Grey',
};

/** The icon and color of a space, as two groups of radios. `id` keeps the groups of two forms on one page apart. */
export function LookPicks({ id, icon, color, disabled, onIcon, onColor }: { id: string; icon: string; color: string; disabled?: boolean; onIcon: (icon: (typeof SPACE_ICONS)[number]) => void; onColor: (color: (typeof SPACE_COLORS)[number]) => void }) {
  return (
    <>
      <fieldset disabled={disabled}>
        <legend>Icon</legend>
        <div className="picks">
          {SPACE_ICONS.map((candidate) => {
            const Glyph = SPACE_GLYPHS[candidate];
            return (
              <label key={candidate} title={candidate}>
                <input type="radio" name={'icon-' + id} value={candidate} checked={icon === candidate} onChange={() => onIcon(candidate)} />
                <span>
                  <Glyph size={20} aria-hidden />
                  <span className="wa-visually-hidden">{candidate}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Color</legend>
        <div className="picks">
          {SPACE_COLORS.map((candidate) => (
            <label key={candidate} title={COLOR_NAMES[candidate]}>
              <input type="radio" name={'color-' + id} value={candidate} checked={color === candidate} onChange={() => onColor(candidate)} />
              <span>
                <span className="swatch" style={{ background: candidate }} />
                <span className="wa-visually-hidden">{COLOR_NAMES[candidate]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}
