/** `a@x.com, @supplier.example` → entries, lowercased; blanks dropped. */
export const parseAllowlist = (text: string) => [...new Set(text.split(/[\s,;]+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
export const MOST_SENDERS = 20;
/** Whether an entry reads as an address, or as @domain for anyone there. The server decides in the end. */
export const isSender = (entry: string) => /^[^\s@]*@[^\s@]+\.[^\s@.]+$/.test(entry);
