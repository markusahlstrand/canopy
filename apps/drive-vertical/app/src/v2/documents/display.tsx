import { FileLock2, FileSpreadsheet, Folder, type LucideIcon } from 'lucide-react';
import { isSealed } from '@canopy/scope-drive/spec/model';
import { FILE_KIND_COLOR, kindForName } from '../../items';
import { KIND_ICON } from '../../file-icon';
import { shortDate, formatTime, localDateOf } from '../../schedule-dates';

export const providers: Record<string, string> = {
  'canopy.a3doc': 'a3doc',
  'canopy.s3': 'NAS / S3',
  'canopy.qonto': 'Qonto',
  'canopy.github': 'GitHub',
};
export function displayDate(instant: string) {
  return shortDate(localDateOf(new Date(instant)));
}
export const timestamp = (instant: string) => displayDate(instant) + ' · ' + formatTime(instant);
/** One box for every row's icon, a folder's and a file's, so they line up. */
function ItemIcon({ icon: Icon, className, color }: { icon: LucideIcon; className?: string; color?: string }) {
  return (
    <span className={'item-icon' + (className ? ' ' + className : '')} style={color ? { color } : undefined} aria-hidden>
      <Icon size={22} strokeWidth={1.75} />
    </span>
  );
}
export const FolderIcon = () => <ItemIcon icon={Folder} />;
export function DocumentIcon({ name, mime }: { name: string; mime?: string | null }) {
  // Said as well: where the name does not tell, the icon is all that does.
  if (isSealed(name, mime)) return <><ItemIcon icon={FileLock2} /><span className="wa-visually-hidden">Encrypted: </span></>;
  if (/\.(xlsx?|csv|tsv|ods)$/i.test(name)) return <ItemIcon icon={FileSpreadsheet} className="sheet" />;
  const kind = kindForName(name);
  return <ItemIcon icon={KIND_ICON[kind]} color={`hsl(${FILE_KIND_COLOR[kind]})`} />;
}
