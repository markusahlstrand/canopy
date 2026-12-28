/**
 * Projects, and where to buy things: a household's "bygga altan", "lägga konstgräs", "bygga skåp
 * i tvättstugan", and the shop someone is standing in.
 *
 * A **project** is a thing a space is working towards over weeks: a name, a status, optionally a
 * start and a target date, and an emoji and colour to tell it apart. It keeps nothing of its own
 * that the space already keeps somewhere:
 *
 *  - its tasks are the space's tasks (`spec/scheduling.ts`) that name it (`projectId`), on any
 *    to-do list; a task that marks a point rather than work to do is a `milestone`;
 *  - what it needs bought is on its own shopping list (`listId`), made with it and not shown among
 *    the space's lists, so the things to buy for it are items like any other: ticked off, learnt
 *    from, found in a shop. An item on another shopping list may name the project too;
 *  - what was found out for it (photos, quotes, PDFs, links) is in its own folder of the space's
 *    drive (`folderId`, `Projects/<name>`), beside a plain notes area.
 *
 * A project may carry **labels**, free words such as "house", as a file does (`file_details`): they
 * gather projects that belong together, here or across the spaces someone reads, and say nothing
 * about who may see what. Nothing joins them in storage: each space keeps its own projects' words.
 *
 * Removing a project takes nothing else with it: its tasks stay on their lists without it, its
 * list stays as an ordinary shopping list under its name, and its folder stays in the drive.
 *
 * **Where to buy** is a store TYPE, not a chain: "Groceries", "DIY & hardware", "Paint" — what kind
 * of shop sells it. A space keeps its own stores, each a chain and the types it covers (Lidl:
 * groceries, and some DIY), seeded with what is common in Spain and Sweden. An item may instead be
 * pinned to one store ("only at IKEA"). Standing in a store, the space's unbought items that store
 * covers (`storeCovers`) are the ones to look for, on every shopping list and every project at once.
 *
 * A new item's type is guessed from its name (`suggestStoreType`, Swedish, Spanish and English
 * words), and is only ever a guess: whoever adds it can change it.
 *
 * Not here yet, on purpose: an aisle order per store, a project's own sections, templates, and
 * renaming a project's folder when the project is renamed.
 */
import { z } from '@substrat-run/contracts';
import { localDate, task, taskList } from './scheduling.js';
import { STORE_TYPES, storeType, type StoreType } from './store-types.js';
export * from './store-types.js';

/** Where a project stands: not started, being worked on, put aside for now, or finished. */
export const PROJECT_STATUSES = ['planned', 'active', 'paused', 'done'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** The folder of the space's drive a new project's folder is made in. */
export const PROJECTS_FOLDER = 'Projects';

/** A colour as the space style writes it: `#rrggbb`. */
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour as #rrggbb');
/** One emoji (or a few code points that draw as one), not a sentence. */
const emoji = z.string().trim().min(1).max(16);
const projectName = z.string().trim().min(1).max(100);
const description = z.string().max(2_000);
const projectNotes = z.string().max(50_000);
/** As many and as long as a file's labels. */
export const MAX_LABELS = 20, MAX_LABEL_LENGTH = 100;
const labels = z.array(z.string().trim().min(1).max(MAX_LABEL_LENGTH)).max(MAX_LABELS);

/** What two labels are compared by: "House" and "house" are one label. */
export const labelKey = (label: string): string => label.trim().normalize('NFC').toLowerCase();
/** The labels trimmed, each once, as first written. */
export function distinctLabels(given: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const label of given) if (label.trim() && !seen.has(labelKey(label))) seen.set(labelKey(label), label.trim());
  return [...seen.values()];
}

export const project = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** The project's research notes, as plain text. */
  notes: z.string(),
  status: z.enum(PROJECT_STATUSES),
  /** Local dates (`YYYY-MM-DD`), each optional; a target is never before the start. */
  startDate: z.string().nullable(),
  targetDate: z.string().nullable(),
  emoji: z.string().nullable(),
  color: z.string().nullable(),
  /** Free words it is found by, each once whatever its case. */
  labels: z.array(z.string()),
  /** Its folder in the space's drive, or null where there is none (a connected space makes none) or the reader may not open it. */
  folderId: z.string().nullable(),
  /** Its own shopping list: what it needs bought. */
  listId: z.string().nullable(),
  /** Open tasks, finished tasks, and items still to buy, as the read found them. */
  openTasks: z.number().int(),
  doneTasks: z.number().int(),
  toBuy: z.number().int(),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  revision: z.number().int(),
});
export type Project = z.infer<typeof project>;

/** Why a project's dates cannot stand together, or null when they can. */
export function projectDatesProblem(start: string | null, target: string | null): string | null {
  return start !== null && target !== null && target < start ? 'a project’s target date is on or after its start' : null;
}

export const createProjectInput = z.object({
  name: projectName,
  description: description.optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  startDate: localDate.nullable().optional(),
  targetDate: localDate.nullable().optional(),
  emoji: emoji.nullable().optional(),
  color: color.nullable().optional(),
  labels: labels.optional().describe('Free words that gather projects, such as "house"'),
});
export const updateProjectInput = z.object({
  projectId: z.string(), revision: z.number().int(),
  name: projectName.optional(),
  description: description.optional(),
  notes: projectNotes.optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  startDate: localDate.nullable().optional(),
  targetDate: localDate.nullable().optional(),
  emoji: emoji.nullable().optional(),
  color: color.nullable().optional(),
  labels: labels.optional().describe('All its labels: the ones left out are taken off'),
});

// ---------------------------------------------------------------------------------------------
// Where to buy



export const store = z.object({
  id: z.string(),
  name: z.string(),
  /** The types of thing it sells, in the order of `STORE_TYPES`. */
  types: z.array(storeType),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  revision: z.number().int(),
});
export type Store = z.infer<typeof store>;

const storeName = z.string().trim().min(1).max(100);
const storeTypes = z.array(storeType).min(1).max(STORE_TYPES.length);
export const createStoreInput = z.object({ name: storeName, types: storeTypes });
export const updateStoreInput = z.object({ storeId: z.string(), revision: z.number().int(), name: storeName.optional(), types: storeTypes.optional() });

/** The types in their one order, each once. */
export const sortedTypes = (types: readonly StoreType[]): StoreType[] => STORE_TYPES.filter(type => types.includes(type));

/**
 * The stores a space starts with: what is common in Spain and Sweden. Each is the space's own
 * from then on, to rename, retype or remove. Ids are fixed so the seed is the same everywhere.
 */
export const DEFAULT_STORES: readonly { id: string; name: string; types: readonly StoreType[] }[] = [
  { id: 'store-mercadona', name: 'Mercadona', types: ['groceries'] },
  { id: 'store-carrefour', name: 'Carrefour', types: ['groceries'] },
  { id: 'store-lidl', name: 'Lidl', types: ['groceries', 'diy'] },
  { id: 'store-ica', name: 'ICA', types: ['groceries'] },
  { id: 'store-coop', name: 'Coop', types: ['groceries'] },
  { id: 'store-willys', name: 'Willys', types: ['groceries'] },
  { id: 'store-leroy-merlin', name: 'Leroy Merlin', types: ['diy', 'paint', 'electrical', 'garden'] },
  { id: 'store-bricomart', name: 'Bricomart', types: ['diy', 'paint', 'electrical', 'garden'] },
  { id: 'store-bauhaus', name: 'Bauhaus', types: ['diy', 'paint', 'electrical', 'garden'] },
  { id: 'store-byggmax', name: 'Byggmax', types: ['diy', 'paint', 'garden'] },
  { id: 'store-clas-ohlson', name: 'Clas Ohlson', types: ['diy', 'electrical'] },
  { id: 'store-ikea', name: 'IKEA', types: ['furniture'] },
  { id: 'store-jysk', name: 'Jysk', types: ['furniture'] },
  { id: 'store-decathlon', name: 'Decathlon', types: ['sport'] },
  { id: 'store-plantagen', name: 'Plantagen', types: ['garden'] },
  { id: 'store-verdecora', name: 'Verdecora', types: ['garden'] },
  { id: 'store-farmacia', name: 'Farmacia', types: ['pharmacy'] },
  { id: 'store-apotek', name: 'Apotek', types: ['pharmacy'] },
];

/** What decides whether a store covers an item: a store it is pinned to, else its type. */
export interface StoreRule { storeType: string | null; storeId: string | null }

/**
 * Whether `store` sells `item`: the store it is pinned to, and no other; else any store of its
 * type. An item with neither is not any one store's, and is shown apart as not sorted yet.
 */
export function storeCovers(store: Pick<Store, 'id' | 'types'>, item: StoreRule): boolean {
  if (item.storeId !== null) return item.storeId === store.id;
  return item.storeType !== null && (store.types as readonly string[]).includes(item.storeType);
}

/**
 * Words that say what kind of shop sells a thing, in Swedish, Spanish and English. A word of four
 * letters or more is found inside a longer one ("målarfärg", "toalettpapper", "trallskruv"); a
 * shorter one only on its own ("öl", "ris", "led"). The longest word found decides, so
 * "träolja" is paint although "olja" alone would be groceries.
 */
const KEYWORDS: Record<Exclude<StoreType, 'other'>, readonly string[]> = {
  groceries: [
    'mjölk', 'milk', 'leche', 'bröd', 'bread', 'pan', 'ost', 'cheese', 'queso', 'smör', 'butter', 'mantequilla', 'ägg', 'egg', 'eggs', 'huevos',
    'kaffe', 'coffee', 'café', 'te', 'tea', 'té', 'banan', 'banana', 'plátano', 'äpple', 'äpplen', 'apple', 'manzana', 'tomat', 'tomato', 'tomate',
    'potatis', 'potato', 'patata', 'lök', 'onion', 'cebolla', 'pasta', 'ris', 'rice', 'arroz', 'kyckling', 'chicken', 'pollo', 'kött', 'meat', 'carne',
    'fisk', 'fish', 'pescado', 'lax', 'salmon', 'salmón', 'yoghurt', 'yogurt', 'yogur', 'juice', 'zumo', 'agua', 'öl', 'beer', 'cerveza', 'vin', 'wine',
    'vino', 'socker', 'sugar', 'azúcar', 'mjöl', 'flour', 'harina', 'olivolja', 'olive oil', 'aceite de oliva', 'matolja', 'rapsolja', 'olja',
    'toapapper', 'toalettpapper', 'toilet paper', 'papel higiénico', 'hushållspapper', 'kitchen roll', 'diskmedel', 'washing-up liquid', 'lavavajillas',
    'tvättmedel', 'detergent', 'detergente', 'frukt', 'fruit', 'fruta', 'grönsaker', 'vegetables', 'verdura', 'godis', 'sweets', 'chocolate', 'choklad',
    'flingor', 'cereal', 'müsli', 'jamón', 'chorizo', 'sallad', 'lettuce', 'lechuga', 'gurka', 'cucumber', 'pepino', 'citron', 'lemon', 'limón',
    'apelsin', 'naranja', 'korv', 'sausage', 'salchicha', 'skinka', 'ham', 'bacon', 'tonfisk', 'tuna', 'atún', 'bönor', 'beans', 'judías',
    'garbanzos', 'kikärtor', 'mozzarella', 'parmesan', 'grädde', 'cream', 'nata', 'yoghurt', 'havregryn', 'oats', 'avena', 'jordgubbar', 'strawberries', 'fresas', 'jordnötter', 'peanuts', 'eggplant', 'aubergine', 'berenjena',
    'räkor', 'gambas', 'camarones', 'blöjor', 'nappies',
    'pañales', 'tandkräm', 'toothpaste', 'pasta de dientes', 'schampo', 'shampoo', 'champú', 'tvål', 'soap', 'jabón',
  ],
  diy: [
    'skruv', 'screw', 'screws', 'tornillo', 'spik', 'nail', 'nails', 'clavo', 'plugg', 'borr', 'drill', 'taladro', 'broca', 'såg', 'saw', 'sierra',
    'hammare', 'hammer', 'martillo', 'trall', 'decking', 'tarima', 'regel', 'reglar', 'plank', 'planka', 'plywood', 'osb', 'gips', 'gipsskiva',
    'plasterboard', 'pladur', 'yeso', 'cement', 'cemento', 'betong', 'concrete', 'hormigón', 'silikon', 'silicone', 'silicona', 'fogmassa',
    'lim', 'glue', 'pegamento', 'bräda', 'brädor', 'tablón', 'madera', 'virke', 'timber', 'lumber', 'gångjärn', 'hinge', 'bisagra', 'beslag',
    'tejp', 'tape', 'cinta', 'skiftnyckel', 'wrench', 'llave inglesa', 'verktyg', 'tool', 'herramienta', 'stege', 'ladder', 'escalera',
    'kakel', 'tile', 'tiles', 'azulejo', 'baldosa', 'rör', 'pipe', 'tubería', 'blandare', 'grifo', 'faucet', 'slippapper', 'sandpaper', 'lija',
    'isolering', 'insulation', 'aislante', 'vinkeljärn', 'bracket', 'escuadra', 'mutter', 'tuerca', 'bricka', 'arandela', 'golvlist',
    'rodapié', 'laminat', 'laminate', 'laminado', 'dörr', 'door', 'puerta', 'stolpsko', 'plintar', 'markskruv', 'byggplast', 'skruvdragare',
  ],
  paint: [
    'färg', 'paint', 'pintura', 'målarfärg', 'pensel', 'brush', 'pincel', 'brocha', 'roller', 'rodillo', 'lackfärg', 'varnish', 'barniz', 'spackel',
    'filler', 'masilla', 'träolja', 'wood oil', 'aceite para madera', 'terrassolja', 'deck oil', 'lasyr', 'lasur', 'betsning',
    'grundfärg', 'primer', 'imprimación', 'maskeringstejp', 'målartejp', 'masking tape', 'cinta de carrocero', 'täckplast', 'dust sheet',
  ],
  electrical: [
    'glödlampa', 'lampor', 'bulb', 'light bulb', 'bombilla', 'led', 'kabel', 'cable', 'skarvsladd', 'extension cord', 'alargador', 'eluttag',
    'uttag', 'socket', 'enchufe', 'strömbrytare', 'switch', 'interruptor', 'batteri', 'batterier', 'battery', 'batteries', 'pilas', 'batería',
    'laddare', 'charger', 'cargador', 'säkring', 'fuse', 'fusible', 'kopplingsdosa', 'grenuttag', 'power strip', 'regleta', 'dimmer', 'timer',
    'temporizador', 'rörelsevakt', 'motion sensor', 'ljusslinga', 'fairy lights', 'guirnalda de luces', 'elkabel', 'downlight',
  ],
  garden: [
    'jord', 'soil', 'compost', 'tierra', 'gödsel', 'fertiliser', 'fertilizer', 'abono', 'frön', 'seeds', 'semillas', 'växt', 'växter', 'plant',
    'plants', 'planta', 'blomma', 'blommor', 'flowers', 'flores', 'kruka', 'krukor', 'maceta', 'slang', 'hose', 'manguera', 'gräsklippare',
    'lawnmower', 'cortacésped', 'konstgräs', 'artificial grass', 'césped artificial', 'gräsfrö', 'grass seed', 'césped', 'trädgård', 'jardín',
    'kratta', 'rake', 'rastrillo', 'spade', 'pala', 'sekatör', 'secateurs', 'tijeras de podar', 'bevattning', 'irrigation', 'riego',
    'droppslang', 'marktäckväv', 'weed membrane', 'malla antihierbas', 'bark', 'corteza', 'grus', 'gravel', 'grava', 'gravilla', 'singel',
    'stenmjöl', 'sandlåda', 'plantering', 'olivträd', 'buske', 'häck',
  ],
  furniture: [
    'soffa', 'sofa', 'sofá', 'stol', 'stolar', 'chair', 'silla', 'bord', 'table', 'mesa', 'säng', 'bed', 'cama', 'madrass', 'mattress', 'colchón',
    'hylla', 'hyllor', 'shelf', 'shelves', 'estantería', 'garderob', 'wardrobe', 'armario', 'skåp', 'skåpdörr', 'skåpdörrar', 'cabinet', 'kudde', 'kuddar', 'cushion',
    'cojín', 'matta', 'rug', 'alfombra', 'gardin', 'gardiner', 'curtain', 'curtains', 'cortina', 'lampa', 'lamp', 'lámpara', 'spegel', 'mirror',
    'espejo', 'förvaringslåda', 'storage box', 'caja de almacenaje', 'byrå', 'dresser', 'cómoda', 'utemöbler', 'garden furniture', 'muebles de jardín',
    'parasoll', 'parasol', 'sombrilla', 'handdukar', 'towels', 'toallas', 'påslakan', 'duvet cover', 'funda nórdica',
  ],
  sport: [
    'cykel', 'bike', 'bicycle', 'bicicleta', 'boll', 'ball', 'pelota', 'balón', 'löparskor', 'running shoes', 'zapatillas', 'padel', 'pádel',
    'tennis', 'tenis', 'racket', 'raqueta', 'simglasögon', 'goggles', 'gafas de natación', 'yogamatta', 'yoga mat', 'esterilla',
    'träningskläder', 'sportswear', 'ropa deportiva', 'tält', 'tent', 'tienda de campaña', 'sovsäck', 'sleeping bag', 'saco de dormir',
    'cykelhjälm', 'helmet', 'casco', 'hantlar', 'dumbbells', 'mancuernas', 'snorkel', 'fotboll', 'football', 'fútbol',
  ],
  pharmacy: [
    'alvedon', 'ipren', 'paracetamol', 'ibuprofen', 'ibuprofeno', 'plåster', 'tiritas', 'band-aid', 'plasters', 'medicin', 'medicine',
    'medicamento', 'värktabletter', 'painkillers', 'solkräm', 'sunscreen', 'protector solar', 'crema solar', 'vitamin', 'vitamins', 'vitaminas',
    'termometer', 'thermometer', 'termómetro', 'näsdroppar', 'nasal spray', 'hostmedicin', 'cough syrup', 'jarabe', 'receptet', 'prescription',
    'receta', 'apotek', 'farmacia', 'pharmacy', 'myggmedel', 'insect repellent', 'repelente',
  ],
};

const normal = (text: string) => text.normalize('NFC').toLocaleLowerCase();
/** The keywords longest first, each with its type and whether it must stand as a word of its own. */
const LOOKUP = (Object.entries(KEYWORDS) as [StoreType, readonly string[]][])
  .flatMap(([type, words]) => words.map(word => ({ type, word: normal(word), alone: [...word].length < 4 })))
  .sort((a, b) => b.word.length - a.word.length);

/** The words of a name, as the short keywords are compared with them. */
const wordsOf = (text: string) => text.split(/[^\p{L}\p{N}-]+/u).filter(Boolean);

/**
 * The kind of shop a thing is most likely bought in, from its name, or null when nothing in it
 * says. A guess to start from, never more: "Trall 28x120" is DIY, "Målarfärg vit" paint, "Leche"
 * groceries, "Konstgräs 20 m²" garden.
 */
export function suggestStoreType(title: string): StoreType | null {
  const text = normal(title);
  const words = new Set(wordsOf(text));
  for (const { type, word, alone } of LOOKUP) {
    if (alone ? words.has(word) : text.includes(word)) return type;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Reads

/** The most open items one shopping read returns: every shopping list and project at once. */
export const SHOPPING_LIMIT = 1_000;

/** One heading of a store's items: a project, or a shopping list of the space's own. */
export interface StoreGroup<T> {
  /** `project:<id>` or `list:<id>`, unique in one gathering. */
  key: string;
  kind: 'project' | 'list';
  id: string;
  name: string;
  emoji: string | null;
  items: T[];
}

/** An item as `gatherStore` reads it. */
export interface StoreItem extends StoreRule { title: string; listId: string | null; projectId: string | null }

/**
 * What to look for in `store`: the open `items` it covers (`storeCovers`), under the project each
 * is for, or else the list it is on — projects first, then lists, each by name — and apart, the
 * ones nobody has said where to buy (`unsorted`). The caller passes open items only; an item of a
 * project or list it does not know is put under its list, or "Other".
 */
export function gatherStore<T extends StoreItem>(
  store: Pick<Store, 'id' | 'types'>, items: readonly T[],
  lists: readonly { id: string; name: string }[], projects: readonly { id: string; name: string; emoji: string | null }[],
): { groups: StoreGroup<T>[]; unsorted: T[] } {
  const listNames = new Map(lists.map(l => [l.id, l.name]));
  const projectsById = new Map(projects.map(p => [p.id, p]));
  const groups = new Map<string, StoreGroup<T>>();
  const unsorted: T[] = [];
  for (const item of items) {
    if (item.storeType === null && item.storeId === null) { unsorted.push(item); continue; }
    if (!storeCovers(store, item)) continue;
    const owner = item.projectId ? projectsById.get(item.projectId) : undefined;
    const group: Omit<StoreGroup<T>, 'items'> = owner
      ? { key: `project:${owner.id}`, kind: 'project', id: owner.id, name: owner.name, emoji: owner.emoji }
      : { key: `list:${item.listId ?? ''}`, kind: 'list', id: item.listId ?? '', name: listNames.get(item.listId ?? '') ?? 'Other', emoji: null };
    const found = groups.get(group.key);
    if (found) found.items.push(item);
    else groups.set(group.key, { ...group, items: [item] });
  }
  const order = (g: StoreGroup<T>) => (g.kind === 'project' ? 0 : 1);
  return {
    groups: [...groups.values()].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)),
    unsorted,
  };
}

/** Every open thing to buy in the space, with what is needed to sort it by store offline. */
export const shoppingRead = z.object({
  /** Open items on every shopping list, projects' own included. */
  items: z.array(task),
  lists: z.array(taskList),
  projects: z.array(project),
  stores: z.array(store),
  canWrite: z.boolean(),
  me: z.string(),
  /** Where the items go on, as `after`, when there are more than one page holds; null on the last page. */
  next: z.string().nullable(),
});
export type ShoppingRead = z.infer<typeof shoppingRead>;

const storeGroup = z.object({
  key: z.string(), kind: z.enum(['project', 'list']), id: z.string(), name: z.string(), emoji: z.string().nullable(), items: z.array(task),
});
/** What to look for in one store, gathered (`gatherStore`). */
export const storeView = z.object({
  store,
  groups: z.array(storeGroup),
  /** Items nobody has said where to buy: worth a look in any store. */
  unsorted: z.array(task),
  canWrite: z.boolean(),
});
export type StoreView = z.infer<typeof storeView>;
