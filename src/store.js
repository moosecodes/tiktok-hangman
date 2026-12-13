import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';

export function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.warn(`Could not read ${path}: ${err.message}. Starting fresh.`);
    return fallback;
  }
}

/** Returns a function that saves `getData()` to `path` at most once per `delayMs`. */
export function debouncedSaver(path, getData, delayMs = 1000) {
  let timer = null;
  const save = () => {
    timer = null;
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(getData(), null, 2));
    renameSync(tmp, path); // write-then-rename, so a crash never leaves half a file
  };
  const schedule = () => { timer ??= setTimeout(save, delayMs); };
  schedule.flush = () => { if (timer) { clearTimeout(timer); save(); } };
  return schedule;
}

/**
 * Draws phrases in shuffled order without repeats until every phrase is used.
 * `getEnabled()` returns the category names to draw from (null = all of them);
 * when that choice changes, drawing starts over from the new set.
 */
export function phraseBag(phrasesByCategory, getEnabled = () => null) {
  let bag = [];
  let bagKey = null;
  return () => {
    const enabled = getEnabled();
    const cats = Object.keys(phrasesByCategory).filter((c) => !enabled || enabled.includes(c));
    const key = cats.join('\n');
    if (key !== bagKey) { bag = []; bagKey = key; }
    if (bag.length === 0) {
      // Entries are "Phrase" or { "phrase": "Phrase", "hint": "a clue" }.
      bag = cats.flatMap((category) => phrasesByCategory[category].map((p) =>
        (typeof p === 'string' ? { category, phrase: p } : { category, phrase: p.phrase, hint: p.hint })));
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
    }
    if (bag.length === 0) throw new Error('No phrases in the chosen subjects');
    return bag.pop();
  };
}
