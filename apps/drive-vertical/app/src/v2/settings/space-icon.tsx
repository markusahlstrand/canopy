import { Calendar, Cloud, Folder, House, Star, Users } from 'lucide-react';

export const SPACE_GLYPHS = { folder: Folder, home: House, calendar: Calendar, users: Users, cloud: Cloud, star: Star };

/** A space's icon on a tint of its color. */
export function SpaceIcon({ icon, color }: { icon: string; color: string }) {
  const Glyph = SPACE_GLYPHS[icon as keyof typeof SPACE_GLYPHS] ?? Folder;
  return (
    <span className="space-icon" style={{ ['--space-color' as string]: color }} aria-hidden>
      <Glyph size={20} />
    </span>
  );
}
