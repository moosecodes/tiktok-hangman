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

/**
 * @param {string} topic e.g. "90s movies"
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {typeof fetch} [opts.fetchImpl] for tests
 * @returns {Promise<{phrases: string[], sources: {title: string, url: string}[]}>}
 */
export async function searchSubject(topic, { apiKey, fetchImpl = fetch }) {
  topic = String(topic ?? '').trim();
  if (!topic) throw new Error('Type a topic to search for');
  if (topic.length > 80) throw new Error('Keep the topic under 80 characters');
  if (!apiKey) throw new Error('No Tavily API key yet: add TAVILY_API_KEY to the .env file and restart the game');

  let res;
  try {
    res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query: `List 25 well-known ${topic}. Reply with only their names, separated by commas.`,
        search_depth: 'basic',      // 1 credit per search
        include_answer: 'advanced', // the written answer we parse
        max_results: 5,
        safe_search: true,
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new Error(`Couldn't reach Tavily (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
  if (!res.ok) throw new Error(FRIENDLY_ERRORS[res.status] ?? `Tavily search failed (HTTP ${res.status})`);

  const data = await res.json();
  const phrases = extractPhrases(data.answer ?? '');
  const sources = (data.results ?? []).slice(0, 5).map((r) => ({ title: String(r.title ?? ''), url: String(r.url ?? '') }));
  if (phrases.length === 0) throw new Error(`Tavily didn't return a usable list for "${topic}". Try wording it differently, e.g. "famous ${topic}".`);
  return { phrases, sources };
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
    piece = piece.split(/\s[-–—]\s|:\s/)[0];   // "Titanic - a 1997 romance" -> "Titanic"
    // Trim the sentence's end: "Toy Story. These films defined..." -> "Toy Story"
    piece = piece.split(/\.\s+(?=[A-Z])/)[0];
    piece = piece.replace(/^[\s\-*"“”'‘’]+|[\s"“”'‘’.!?]+$/g, '').replace(/\s+/g, ' ');

    const letters = (piece.match(/[a-z]/gi) ?? []).length;
    if (letters < 3 || piece.length > 30 || piece.split(' ').length > 5) continue;
    if (!/^[\p{L}\d][\p{L}\d '&.!?,-]*$/u.test(piece)) continue;   // no URLs, emoji or odd symbols
    if (PROSE.test(piece)) continue;

    const key = piece.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(piece);
    if (out.length >= 30) break;
  }
  return out;
}
