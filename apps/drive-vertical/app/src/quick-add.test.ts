import { describe, expect, it } from 'vitest';
import { completing, parseQuickAdd, tokenKey, type QuickAddContext } from './quick-add';

// A Monday.
const TODAY = '2026-11-30';
const ctx: QuickAddContext = {
  today: TODAY,
  me: 'p-me',
  people: [
    { principal: 'p-me', name: 'Markus Ahlstrand', email: 'markus@example.com' },
    { principal: 'p-anna', name: 'Anna Berg', email: 'anna@example.com' },
    { principal: 'p-anna2', name: 'Anna Lund', email: null },
    { principal: 'p-edda', name: 'Edda', email: 'edda@example.com' },
  ],
  lists: [{ id: 'l-errands', name: 'Errands' }, { id: 'l-home', name: 'Home projects' }, { id: 'l-arenden', name: 'Ärenden' }],
};
const parse = (text: string, over: Partial<QuickAddContext> = {}) => parseQuickAdd(text, { ...ctx, ...over });

describe('dates', () => {
  it.each([
    ['beställa starlink today', '2026-11-30'],
    ['beställa starlink idag', '2026-11-30'],
    ['beställa starlink i dag', '2026-11-30'],
    ['@today beställa starlink', '2026-11-30'],
    ['beställa starlink tomorrow', '2026-12-01'],
    ['beställa starlink imorgon', '2026-12-01'],
    ['beställa starlink i morgon', '2026-12-01'],
    ['beställa starlink imorn', '2026-12-01'],
    ['beställa starlink @tom', '2026-12-01'],
    ['beställa starlink övermorgon', '2026-12-02'],
    ['beställa starlink day after tomorrow', '2026-12-02'],
    ['beställa starlink next week', '2026-12-07'],
    ['beställa starlink nästa vecka', '2026-12-07'],
    ['beställa starlink i helgen', '2026-12-05'],
    ['beställa starlink friday', '2026-12-04'],
    ['beställa starlink på fredag', '2026-12-04'],
    ['beställa starlink on Friday', '2026-12-04'],
    ['beställa starlink @fre', '2026-12-04'],
    ['beställa starlink in 3 days', '2026-12-03'],
    ['beställa starlink om 2 veckor', '2026-12-14'],
    ['beställa starlink in a month', '2026-12-30'],
    ['beställa starlink om ett år', '2027-11-30'],
    ['beställa starlink 5 dec', '2026-12-05'],
    ['beställa starlink den 24 december', '2026-12-24'],
    ['beställa starlink dec 5th', '2026-12-05'],
    ['beställa starlink 5/12', '2026-12-05'],
    ['beställa starlink 2027-01-15', '2027-01-15'],
  ])('%s', (text, due) => {
    const read = parse(text);
    expect(read.due).toBe(due);
    expect(read.title).toBe('beställa starlink');
  });

  it('takes a weekday that is today as next week’s', () => {
    expect(parse('call monday').due).toBe('2026-12-07');
  });

  it('moves a day already gone this year to the next', () => {
    expect(parse('renew passport 3 march').due).toBe('2027-03-03');
    expect(parse('renew passport 3 march 2026').due).toBe('2026-03-03');
  });

  it('keeps the end of a month for a month that is shorter', () => {
    expect(parse('pay rent in 3 months', { today: '2026-11-30' }).due).toBe('2027-02-28');
  });

  it('leaves a day that does not exist as words', () => {
    const read = parse('plan 31/2');
    expect(read.due).toBeUndefined();
    expect(read.title).toBe('plan 31/2');
  });

  it('needs @ for the short forms that are words of their own', () => {
    expect(parse('the sun is out').due).toBeUndefined();
    expect(parse('sat down with tom').tokens).toEqual([]);
    expect(parse('call @sun').due).toBe('2026-12-06');
  });

  it('does not read a word that only starts like a date', () => {
    expect(parse('buy tomatoes').tokens).toEqual([]);
    expect(parse('todays list').tokens).toEqual([]);
    expect(parse('fredagsmys').tokens).toEqual([]);
  });

  it('reads the first date and leaves the next as words', () => {
    const read = parse('move meeting from tomorrow to friday');
    expect(read.due).toBe('2026-12-01');
    expect(read.title).toBe('move meeting from to friday');
  });

  it('leaves a later phrase of a kind already read as words, all of it', () => {
    const read = parse('call every monday then every tuesday');
    expect(read.tokens.map(t => t.kind)).toEqual(['repeat']);
    expect(read.due).toBe('2026-11-30');
    expect(read.title).toBe('call then every tuesday');
  });

  it('leaves no space before punctuation where a part was taken out', () => {
    expect(parse('Buy milk tomorrow.').title).toBe('Buy milk.');
    expect(parse('call bank tomorrow, then ring').title).toBe('call bank, then ring');
    expect(parse('call (tomorrow) back').title).toBe('call () back');
  });

  it('reads any case', () => {
    expect(parse('Ring Banken IMORGON').due).toBe('2026-12-01');
  });
});

describe('repeats', () => {
  it.each([
    ['water plants daily', 'daily', 1],
    ['vattna blommor dagligen', 'daily', 1],
    ['water plants every day', 'daily', 1],
    ['vattna blommor varje dag', 'daily', 1],
    ['take out trash weekly', 'weekly', 1],
    ['ta ut soporna varje vecka', 'weekly', 1],
    ['ta ut soporna veckovis', 'weekly', 1],
    ['pay rent monthly', 'monthly', 1],
    ['betala hyran varje månad', 'monthly', 1],
    ['service car yearly', 'yearly', 1],
    ['besiktning årligen', 'yearly', 1],
    ['clean filter every 3 weeks', 'weekly', 3],
    ['byta filter var 3:e vecka', 'weekly', 3],
    ['change sheets every other week', 'weekly', 2],
    ['byta lakan varannan vecka', 'weekly', 2],
    ['deklarera vartannat år', 'yearly', 2],
  ])('%s', (text, frequency, interval) => {
    const read = parse(text);
    expect(read.recurrence).toEqual({ frequency, interval });
    expect(read.due).toBeUndefined();
  });

  it('starts a repeat on a weekday from that day, today included', () => {
    expect(parse('call mom every monday')).toMatchObject({ title: 'call mom', due: '2026-11-30', recurrence: { frequency: 'weekly', interval: 1 } });
    expect(parse('städa varje fredag')).toMatchObject({ title: 'städa', due: '2026-12-04', recurrence: { frequency: 'weekly', interval: 1 } });
    expect(parse('träning varannan onsdag')).toMatchObject({ due: '2026-12-02', recurrence: { frequency: 'weekly', interval: 2 } });
  });

  it('lets a said date start a repeat', () => {
    expect(parse('pay rent monthly 5 dec')).toMatchObject({ title: 'pay rent', due: '2026-12-05', recurrence: { frequency: 'monthly', interval: 1 } });
  });

  it('refuses a step longer than the scope keeps', () => {
    expect(parse('check every 0 days').recurrence).toBeUndefined();
  });
});

describe('people and lists', () => {
  it('reads + as a person of the space, by first name, full name or email', () => {
    expect(parse('call bank +Edda')).toMatchObject({ title: 'call bank', assignee: 'p-edda' });
    expect(parse('call bank +edda@example.com')).toMatchObject({ title: 'call bank', assignee: 'p-edda' });
    expect(parse('call bank +Anna Berg tomorrow')).toMatchObject({ title: 'call bank', assignee: 'p-anna', due: '2026-12-01' });
    expect(parse('call bank +markus')).toMatchObject({ assignee: 'p-me' });
  });

  it('reads +me and +jag as the reader', () => {
    expect(parse('call bank +me').assignee).toBe('p-me');
    expect(parse('ring banken +jag').assignee).toBe('p-me');
  });

  it('leaves a name two people share as words', () => {
    const read = parse('call bank +Anna');
    expect(read.assignee).toBeUndefined();
    expect(read.title).toBe('call bank +Anna');
  });

  it('leaves someone not in the space as words', () => {
    expect(parse('email +nobody').title).toBe('email +nobody');
  });

  it('reads # as a list of the space, names with spaces and å/ä/ö too', () => {
    expect(parse('buy paint #Home projects')).toMatchObject({ title: 'buy paint', listId: 'l-home' });
    expect(parse('hämta paket #ärenden imorgon')).toMatchObject({ title: 'hämta paket', listId: 'l-arenden', due: '2026-12-01' });
    expect(parse('fix #1 bug').listId).toBeUndefined();
  });

  it('reads all four at once', () => {
    expect(parse('@today beställa starlink +Edda #Errands varje månad')).toEqual(expect.objectContaining({
      title: 'beställa starlink', due: '2026-11-30', assignee: 'p-edda', listId: 'l-errands', recurrence: { frequency: 'monthly', interval: 1 },
    }));
  });
});

describe('turning a part back into words', () => {
  it('keeps an ignored part as words', () => {
    const first = parse('Write the monthly report');
    expect(first.recurrence).toEqual({ frequency: 'monthly', interval: 1 });
    const again = parse('Write the monthly report', { ignored: new Set([tokenKey(first.tokens[0]!)]) });
    expect(again.recurrence).toBeUndefined();
    expect(again.title).toBe('Write the monthly report');
  });

  it('keeps all of an ignored part as words, not a shorter part of it', () => {
    const ignored = new Set([tokenKey({ kind: 'repeat', text: 'every monday' })]);
    expect(parse('call every monday', { ignored }).tokens).toEqual([]);
  });

  it('leaves a later part of the same kind as words when the first is ignored', () => {
    const read = parse('move meeting from tomorrow to friday', { ignored: new Set(['date:tomorrow']) });
    expect(read.due).toBeUndefined();
    expect(read.title).toBe('move meeting from tomorrow to friday');
    expect(parse('call +Edda or +markus', { ignored: new Set(['person:+edda']) }).assignee).toBeUndefined();
    expect(parse('gym every monday every tuesday', { ignored: new Set(['repeat:every monday']) }).recurrence).toBeUndefined();
  });

  it('names a part the same with or without @', () => {
    expect(tokenKey({ kind: 'date', text: '@Today' })).toBe(tokenKey({ kind: 'date', text: 'today' }));
  });

  it('says where each part is', () => {
    expect(parse('a tomorrow b').tokens).toEqual([expect.objectContaining({ kind: 'date', start: 2, end: 10, text: 'tomorrow' })]);
  });
});

describe('completing', () => {
  it('finds the person or list being typed at the caret', () => {
    expect(completing('call +ed', 8)).toEqual({ kind: 'person', query: 'ed', start: 5 });
    expect(completing('#', 1)).toEqual({ kind: 'list', query: '', start: 0 });
    expect(completing('call +ed now', 12)).toBeNull();
    expect(completing('c++', 3)).toBeNull();
  });
});

describe('times', () => {
  it.each([
    ['däckverkstan idag kl 9', 'däckverkstan', { at: '09:00' }],
    ['däckverkstan vid 9 idag', 'däckverkstan', { at: '09:00' }],
    ['däckverkstan klockan 14.30', 'däckverkstan', { at: '14:30' }],
    ['dentist at 9am', 'dentist', { at: '09:00' }],
    ['dentist at 2pm', 'dentist', { at: '14:00' }],
    ['dentist 12am', 'dentist', { at: '00:00' }],
    ['standup 9:30', 'standup', { at: '09:30' }],
    ['standup @9', 'standup', { at: '09:00' }],
    ['möte kl 9-10', 'möte', { at: '09:00', until: '10:00' }],
    ['möte 14:00–15:30', 'möte', { at: '14:00', until: '15:30' }],
    ['meeting 2-4pm', 'meeting', { at: '14:00', until: '16:00' }],
    ['meeting at 10am to 11:30am', 'meeting', { at: '10:00', until: '11:30' }],
    ['jobba kl 9-5', 'jobba', { at: '09:00', until: '17:00' }],
    ['party 12-1am', 'party', { at: '00:00', until: '01:00' }],
    ['lunch 11-1pm', 'lunch', { at: '11:00', until: '13:00' }],
    ['frukost 9-11am', 'frukost', { at: '09:00', until: '11:00' }],
    ['fest kl 22-01', 'fest', { at: '22:00', until: '01:00' }],
  ])('reads %s', (text, title, time) => {
    expect(parse(text)).toMatchObject({ title, time });
    expect(parse(text).time).toEqual(time);
  });

  it('reads the day beside the time', () => {
    expect(parse('däckverkstan imorgon kl 9')).toMatchObject({ title: 'däckverkstan', due: '2026-12-01', time: { at: '09:00' } });
  });

  it.each([
    'köpa 9 äpplen',
    'betala 9.50 euro',
    'byta filter var 3:e vecka',
    'köpa 2-3 äpplen',
    'läsa sida 3-4',
    'kl 25',
    'at 13pm',
    'kl 9:75',
  ])('reads no time in %s', text => {
    expect(parse(text).time).toBeUndefined();
  });

  it('keeps the time as words on a repeating task, since events do not repeat', () => {
    expect(parse('träning varje måndag kl 18')).toMatchObject({ title: 'träning kl 18', recurrence: { frequency: 'weekly', interval: 1 } });
    expect(parse('träning varje måndag kl 18').time).toBeUndefined();
  });

  it('keeps the time as words when a repeat is picked beside the field', () => {
    expect(parse('träning kl 18', { repeating: true })).toMatchObject({ title: 'träning kl 18' });
    expect(parse('träning kl 18', { repeating: true }).time).toBeUndefined();
  });

  it('can be turned back into words', () => {
    const read = parse('flight at 9am');
    expect(parse('flight at 9am', { ignored: new Set([tokenKey(read.tokens[0]!)]) })).toMatchObject({ title: 'flight at 9am' });
  });
});

describe('show from', () => {
  it.each([
    ['betala elräkningen 31/1 visa från 25/1', 'betala elräkningen', '2027-01-31', '2027-01-25'],
    ['betala elräkningen visas från 25 januari', 'betala elräkningen', undefined, '2027-01-25'],
    ['pay the electricity bill jan 31 show from jan 25', 'pay the electricity bill', '2027-01-31', '2027-01-25'],
    ['Pay rent show from friday', 'Pay rent', undefined, '2026-12-04'],
    ['Pay rent visa från @fre', 'Pay rent', undefined, '2026-12-04'],
    ['renew passport show in 3 weeks', 'renew passport', undefined, '2026-12-21'],
    ['förnya passet visa om 2 veckor', 'förnya passet', undefined, '2026-12-14'],
    ['Book flights Shows from tomorrow', 'Book flights', undefined, '2026-12-01'],
  ])('reads “%s”', (text, title, due, showFrom) => {
    const read = parse(text);
    expect(read).toMatchObject({ title, showFrom });
    expect(read.due).toBe(due);
  });

  it('leaves the words when no date follows, and a second one as words', () => {
    expect(parse('show from the archive')).toEqual({ title: 'show from the archive', tokens: [] });
    expect(parse('visa från kl 9')).not.toHaveProperty('showFrom');
    const twice = parse('Tax return show from 1/3 show from 1/4');
    expect(twice).toMatchObject({ title: 'Tax return show from 1/4', showFrom: '2027-03-01' });
  });

  it('turns back into words as a whole', () => {
    const read = parse('Gift visa från 25/1');
    const token = read.tokens.find(t => t.kind === 'show')!;
    expect(parse('Gift visa från 25/1', { ignored: new Set([tokenKey(token)]) })).toEqual({ title: 'Gift visa från 25/1', tokens: [] });
  });
});

describe('show before', () => {
  it.each([
    ['Betala fakturan 31/1 visa 3 dagar innan', 'Betala fakturan', '2027-01-31', 'P3D'],
    ['Boka bilbesiktningen visa 2 veckor innan', 'Boka bilbesiktningen', undefined, 'P2W'],
    ['Boka bilbesiktningen visas en vecka före', 'Boka bilbesiktningen', undefined, 'P1W'],
    ['Pay invoice every month show 3 days before', 'Pay invoice', undefined, 'P3D'],
    ['Book the car inspection show two weeks ahead', 'Book the car inspection', undefined, 'P2W'],
    ['Water the plants tomorrow visa 1 dag innan', 'Water the plants', '2026-12-01', 'P1D'],
    ['Pay rent visa samma dag', 'Pay rent', undefined, 'P0D'],
    ['Pay rent show on the day', 'Pay rent', undefined, 'P0D'],
    ['Renew the licence visa alltid', 'Renew the licence', undefined, 'always'],
    ['Renew the licence always show', 'Renew the licence', undefined, 'always'],
  ])('reads “%s”', (text, title, due, showBefore) => {
    const read = parse(text);
    expect(read).toMatchObject({ title, showBefore });
    expect(read.due).toBe(due);
    expect(read).not.toHaveProperty('showFrom');
  });

  it('leaves a lead past a year, or a second rule, as words', () => {
    expect(parse('Plan visa 60 veckor innan')).not.toHaveProperty('showBefore');
    const twice = parse('Tax return visa 3 dagar innan visa från 1/3');
    expect(twice).toMatchObject({ title: 'Tax return visa från 1/3', showBefore: 'P3D' });
    expect(twice).not.toHaveProperty('showFrom');
    expect(twice).not.toHaveProperty('due');
  });
});

describe('projects and where to buy', () => {
  const projects = [{ id: 'p-deck', name: 'Bygga altan' }, { id: 'p-grass', name: 'Konstgräs' }];
  const stores = [{ id: 's-leroy', name: 'Leroy Merlin' }, { id: 's-ikea', name: 'IKEA' }, { id: 's-el', name: 'El' }];

  it('reads a project after a slash by its name, as a list is read after #', () => {
    expect(parse('köpa skruv /Bygga altan', { projects })).toMatchObject({ title: 'köpa skruv', projectId: 'p-deck' });
    expect(parse('/konstgräs mät gården', { projects })).toMatchObject({ title: 'mät gården', projectId: 'p-grass' });
  });

  it('reads a project whose name starts with a digit or an emoji, and the one picked when two share a name', () => {
    const more = [...projects, { id: 'p-2027', name: '2027 deck' }, { id: 'p-sun', name: '🌞 Solceller' }, { id: 'p-deck-2', name: 'Bygga altan' }];
    expect(parse('köpa virke /2027 deck', { projects: more })).toMatchObject({ title: 'köpa virke', projectId: 'p-2027' });
    expect(parse('ringa elektriker /🌞 Solceller', { projects: more })).toMatchObject({ title: 'ringa elektriker', projectId: 'p-sun' });
    // Two named alike: neither, unless one was picked from the suggestions.
    expect(parse('köpa skruv /Bygga altan', { projects: more }).projectId).toBeUndefined();
    expect(parse('köpa skruv /Bygga altan', { projects: more, pickedProject: 'p-deck-2' })).toMatchObject({ title: 'köpa skruv', projectId: 'p-deck-2' });
    // A slash before a space is no project at all.
    expect(parse('a / b', { projects: more })).toMatchObject({ title: 'a / b' });
  });

  it('leaves a slash that names no project, and one inside a word, as words', () => {
    expect(parse('beställa virke /bygga', { projects })).toMatchObject({ title: 'beställa virke /bygga' });
    expect(parse('köpa och/eller /Okänt', { projects })).toMatchObject({ title: 'köpa och/eller /Okänt' });
    expect(parse('köpa och/eller', { projects }).projectId).toBeUndefined();
  });

  it('reads a kind of shop after a dollar sign, in Swedish, Spanish or English', () => {
    expect(parse('skruv $bygg')).toMatchObject({ title: 'skruv', storeType: 'diy' });
    expect(parse('$färg vit lasyr')).toMatchObject({ title: 'vit lasyr', storeType: 'paint' });
    expect(parse('tiritas $farmacia')).toMatchObject({ title: 'tiritas', storeType: 'pharmacy' });
    expect(parse('milk $groceries')).toMatchObject({ title: 'milk', storeType: 'groceries' });
  });

  it('pins to one store by its name, and a kind of shop wins a name that is also a kind', () => {
    expect(parse('hyllplan $IKEA', { stores })).toMatchObject({ title: 'hyllplan', storeId: 's-ikea' });
    expect(parse('kabel $Leroy Merlin', { stores })).toMatchObject({ title: 'kabel', storeId: 's-leroy' });
    expect(parse('kabel $el', { stores })).toMatchObject({ title: 'kabel', storeType: 'electrical' });
    expect(parse('kabel $el', { stores }).storeId).toBeUndefined();
  });

  it('reads only the kinds it is asked to', () => {
    const kinds = new Set(['project', 'store'] as const);
    const read = parse('skruv imorgon /Bygga altan $bygg', { projects, kinds });
    expect(read).toMatchObject({ title: 'skruv imorgon', projectId: 'p-deck', storeType: 'diy' });
    expect(read.due).toBeUndefined();
    expect(parse('skruv $bygg', { kinds: new Set(['date'] as const) })).toMatchObject({ title: 'skruv $bygg' });
    // Dates without times, repeats or days to show from: those stay words, all of each.
    const dated = parse('Lämna bilen imorgon kl 9 varje vecka visa från fre', { kinds: new Set(['date', 'person'] as const) });
    expect(dated).toMatchObject({ title: 'Lämna bilen kl 9 varje vecka visa från fre', due: '2026-12-01' });
    expect(dated.time ?? dated.recurrence ?? dated.showFrom).toBeUndefined();
  });

  it('offers projects while a slash word is typed', () => {
    expect(completing('köpa skruv /byg', 15)).toEqual({ kind: 'project', query: 'byg', start: 11 });
    expect(completing('1/2', 3)).toBeNull();
  });
});
