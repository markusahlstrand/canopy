import { Icon } from '@canopy/ui';
import type { FileItem } from './items';
import type { NameMode } from './names';
import { SearchHighlight } from './search-highlight';

/** The name a row shows by the view's choice, marked when it is Document AI's suggestion. */
export function ShownName({ file, names, searchQuery }: { file: FileItem; names: NameMode; searchQuery?: string }) {
  const text = names === 'original' ? (file.originalName ?? file.name) : (file.betterName ?? file.name);
  const suggested = names === 'better' && file.betterNameSource === 'ai' && text !== file.name;
  return (
    <>
      {suggested ? <span className="mr-1 inline-flex align-[-2px] text-muted-foreground"><Icon name="sparkles" size={14} /><span className="sr-only">Suggested name: </span></span> : null}
      {searchQuery ? <SearchHighlight text={text} query={searchQuery} mode="prefix" /> : text}
    </>
  );
}
