/**
 * Finds phrases for a new subject with a Tavily web search.
 * Tavily writes a short answer to the query; we ask for a comma-separated list
 * and pull candidate phrases out of it. The host reviews them before saving.
 * Docs: https://docs.tavily.com/documentation/api-reference/endpoint/search
 */

const ENDPOINT = 'https://api.tavily.com/search';

const FRIENDLY_ERRORS = {
  401: 'Tavily rejected the API key. Check TAVILY_API_KEY in your .env file.',
  429: 'Tavily is rate-limiting searches. Wait a minute and try again.',
  432: 'Your Tavily plan has run out of credits for this month.',
  433: 'Your Tavily pay-as-you-go limit has been reached.',
};

/** One Tavily search. Returns the parsed JSON, or throws a readable error. */
async function tavily(body, { apiKey, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('No Tavily API key yet: add TAVILY_API_KEY to the .env file and restart the game');
  let res;
  try {
    res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        search_depth: 'basic',      // 1 credit per search
        include_answer: 'advanced', // the written answer we parse
        safe_search: true,
        ...body,
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new Error(`Couldn't reach Tavily (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
  if (!res.ok) throw new Error(FRIENDLY_ERRORS[res.status] ?? `Tavily search failed (HTTP ${res.status})`);
  return res.json();
}

const sourcesOf = (data, n = 5) =>
  (data.results ?? []).slice(0, n).map((r) => ({ title: String(r.title ?? ''), url: String(r.url ?? '') }));

/**
 * Phrases for a subject, e.g. "90s movies".
 * @param {string} topic
 * @param {{apiKey: string, fetchImpl?: typeof fetch}} opts
 * @returns {Promise<{phrases: string[], sources: {title: string, url: string}[]}>}
 */
export async function searchSubject(topic, opts) {
  topic = String(topic ?? '').trim();
  if (!topic) throw new Error('Type a topic to search for');
  if (topic.length > 80) throw new Error('Keep the topic under 80 characters');
  const data = await tavily({
    query: `List 25 well-known ${topic}. Reply with only their names, separated by commas.`,
    max_results: 5,
  }, opts);
  const phrases = extractPhrases(data.answer ?? '');
  if (phrases.length === 0) throw new Error(`Tavily didn't return a usable list for "${topic}". Try wording it differently, e.g. "famous ${topic}".`);
  return { phrases, sources: sourcesOf(data) };
}

/**
 * Short phrases (names, places, events) from the latest news, optionally on a
 * focus like "sports". Searches the past day; if that finds too little, the
 * past week (a second search, so a second credit).
 * @param {string} [focus]
 * @param {{apiKey: string, fetchImpl?: typeof fetch}} opts
 */
export async function searchNews(focus, opts) {
  focus = String(focus ?? '').trim();
  if (focus.length > 80) throw new Error('Keep the topic under 80 characters');
  const about = focus ? `${focus} news` : 'news';
  const query = `From the latest ${about} headlines, list 15 short names, places or events that people are talking about, `
    + 'each 1 to 4 words, with a short clue of up to 6 words that does not repeat the name. '
    + 'Reply with one per line, in the form: Name — clue';

  let data, items = [];
  for (const time_range of ['day', 'week']) {
    data = await tavily({ query, topic: 'news', time_range, max_results: 10 }, opts);
    items = extractNewsItems(data.answer ?? '');
    if (items.length >= 5) break;
  }
  if (items.length === 0) throw new Error(`Couldn't find usable phrases in the latest ${about}. Try a different focus, e.g. "sports" or "movies".`);
  return { phrases: items.map((i) => i.phrase), hints: items.map((i) => i.hint), sources: sourcesOf(data, 6) };
}

/**
 * Clues for phrases that already exist, e.g. a saved subject. One search.
 * @param {string[]} list the phrases
 * @param {string} subject the subject name, for context ("Basketball", "In the News Dec 13")
 * @param {{apiKey: string, fetchImpl?: typeof fetch}} opts
 * @returns {Promise<Map<string, string>>} phrase (uppercased) -> clue
 */
export async function searchClues(list, subject, opts) {
  const names = list.slice(0, 30);
  if (names.length === 0) return new Map();
  const isNews = /\bnews\b/i.test(subject);
  const data = await tavily({
    query: `For each of these ${isNews ? 'names from recent news' : subject}, write a short clue of up to 6 words `
      + `that does not use any word of the name: ${names.join(', ')}. `
      + 'Reply with one per line, in the form: Name — clue',
    max_results: 5,
    ...(isNews ? { topic: 'news', time_range: 'week' } : {}),
  }, opts);
  const key = (t) => String(t).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const wanted = new Map(names.map((n) => [key(n), n]));
  const clues = new Map();
  for (const { phrase, hint } of extractNewsItems(data.answer ?? '')) {
    const original = wanted.get(key(phrase));
    const clue = original && cleanHint(hint, original);
    if (clue) clues.set(original.toUpperCase(), clue);
  }
  return clues;
}

/** Tidy one candidate name; null if it doesn't look like a short, guessable name. */
function cleanName(piece) {
  // Trim the sentence's end: "Toy Story. These films defined..." -> "Toy Story"
  piece = String(piece).split(/\.\s+(?=[A-Z])/)[0];
  piece = piece.replace(/^[\s\-*"“”'‘’]+|[\s"“”'‘’.!?]+$/g, '').replace(/\s+/g, ' ');
  const letters = (piece.match(/[a-z]/gi) ?? []).length;
  if (letters < 3 || piece.length > 30 || piece.split(' ').length > 5) return null;
  if (!/^[\p{L}\d][\p{L}\d '&.!?,-]*$/u.test(piece)) return null;   // no URLs, emoji or odd symbols
  if (PROSE.test(piece)) return null;
  return piece;
}

/**
 * A clue for a phrase, or '' if it's unusable. A clue that contains a word of
 * the answer (3+ letters) would give it away, so it's dropped.
 */
export function cleanHint(hint, phrase) {
  hint = String(hint ?? '').replace(/\*\*|__|`/g, '').replace(/\[\d+\]/g, '')
    .replace(/^[\s\-–—:|"“”]+|[\s"“”.]+$/g, '').replace(/\s+/g, ' ');
  if (!hint || hint.length > 50 || hint.split(' ').length > 8) return '';
  const words = new Set(String(phrase).toUpperCase().match(/[A-Z]{3,}/g) ?? []);
  const leaks = (hint.toUpperCase().match(/[A-Z]{3,}/g) ?? []).some((w) => words.has(w));
  return leaks ? '' : hint;
}

/**
 * Items with clues from an answer written as lines of "Name — clue"
 * (also "Name - clue", "Name: clue" or "Name | clue"). Falls back to a plain
 * list without clues if the answer isn't in that shape.
 * @returns {{phrase: string, hint: string}[]}
 */
export function extractNewsItems(text) {
  const body = String(text).replace(/\*\*|__|`/g, '').replace(/\s*\([^)]*\)/g, '');
  const items = [];
  const seen = new Set();
  for (const raw of body.split('\n')) {
    const line = raw.trim().replace(/^(\d+[.)]|[-*•])\s+/, '');
    const m = line.match(/^(.+?)\s*(?:\s[—–-]\s|\s?\|\s?|:\s)\s*(.+)$/);
    if (!m) continue;
    const phrase = cleanName(m[1]);
    if (!phrase || seen.has(phrase.toUpperCase())) continue;
    seen.add(phrase.toUpperCase());
    items.push({ phrase, hint: cleanHint(m[2], phrase) });
    if (items.length >= 30) break;
  }
  if (items.length >= 3) return items;
  return extractPhrases(text).map((phrase) => ({ phrase, hint: '' }));
}

// Words that mark a piece of prose ("These films defined the decade") rather than a name.
const PROSE = /\b(these|they|their|them|were|was|have|has|had|include|includes|including|known|popular|famous|list|here|which|example|examples|such|also|other|others|many|several|various)\b/i;

/**
 * Pull short, guessable names out of a written answer like
 * "Here are some 90s movies: Titanic, The Matrix, Toy Story, and Beauty and the Beast."
 * Titles keep their own "and"s; only the list's final "and" is split.
 */
export function extractPhrases(text) {
  let body = String(text)
    .replace(/\*\*|__|`|#+\s/g, '')         // markdown
    .replace(/\[\d+\]/g, '')                // citation marks like [1]
    .replace(/\s*\([^)]*\)/g, '');           // "(1994)", "(director)"

  // Numbered or bulleted lists: one item per line.
  let pieces;
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  const listLines = lines.filter((l) => /^(\d+[.)]|[-*•])\s+/.test(l));
  if (listLines.length >= 3) {
    pieces = listLines.map((l) => l.replace(/^(\d+[.)]|[-*•])\s+/, ''));
  } else {
    // Prose: take the list after a lead-in like "...include:" or "Here are X:".
    const m = body.match(/^[^:]{0,120}:\s+([\s\S]+)$/) ?? body.match(/^.*?\b(?:include|includes|including|such as|are)\s+([\s\S]+)$/i);
    if (m) body = m[1];
    pieces = body.split(/[,;\n]/);
    // "C, and D" / "C and D" at the end of the list
    const last = pieces.length - 1;
    if (last >= 2) {
      if (/^\s*(and|or)\s+/i.test(pieces[last])) {
        pieces[last] = pieces[last].replace(/^\s*(and|or)\s+/i, '');   // "..., and D"
      } else {
        const split = pieces[last].split(/\s+(?:and|or)\s+/i);        // "... C and D"
        if (split.length === 2) pieces.splice(last, 1, ...split);
      }
    }
  }

  const seen = new Set();
  const out = [];
  for (let piece of pieces) {
    piece = cleanName(piece.split(/\s[-–—]\s|:\s/)[0]);   // "Titanic - a 1997 romance" -> "Titanic"
    if (!piece) continue;
    const key = piece.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(piece);
    if (out.length >= 30) break;
  }
  return out;
}
