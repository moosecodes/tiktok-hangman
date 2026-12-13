import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPhrases, extractNewsItems, cleanHint, searchSubject, searchNews, searchClues } from '../src/tavily.js';

test('extracts a comma list with a lead-in and a final "and"', () => {
  const text = 'Some well-known 90s movies include Titanic (1997), The Matrix, Toy Story, Beauty and the Beast, Pulp Fiction, and Jurassic Park. These films defined the decade.';
  assert.deepEqual(extractPhrases(text), ['Titanic', 'The Matrix', 'Toy Story', 'Beauty and the Beast', 'Pulp Fiction', 'Jurassic Park']);
});

test('extracts after a colon and keeps titles with "is", "like" and "and"', () => {
  const text = 'Here are 25 well-known films: Some Like It Hot, This Is Spinal Tap, Pride and Prejudice, Home Alone and Clueless';
  assert.deepEqual(extractPhrases(text), ['Some Like It Hot', 'This Is Spinal Tap', 'Pride and Prejudice', 'Home Alone', 'Clueless']);
});

test('extracts numbered and bulleted lists', () => {
  const text = 'Top picks:\n1. **Golden Retriever** - friendly family dog\n2. Labrador Retriever\n3. German Shepherd: smart\n4. Poodle';
  assert.deepEqual(extractPhrases(text), ['Golden Retriever', 'Labrador Retriever', 'German Shepherd', 'Poodle']);
});

test('drops URLs, long prose and duplicates', () => {
  const text = 'Options include Pizza, https://example.com/x, pizza, a very long sentence that is clearly not a name at all, Tacos';
  assert.deepEqual(extractPhrases(text), ['Pizza', 'Tacos']);
});

test('searchSubject sends the key and parses the answer', async () => {
  let sent;
  const fetchImpl = async (url, opts) => {
    sent = { url, opts };
    return { ok: true, json: async () => ({ answer: 'Cats, Dogs, Rabbits, and Hamsters', results: [{ title: 'Pets', url: 'https://example.com' }] }) };
  };
  const out = await searchSubject('pets', { apiKey: 'tvly-test', fetchImpl });
  assert.equal(sent.url, 'https://api.tavily.com/search');
  assert.equal(sent.opts.headers.authorization, 'Bearer tvly-test');
  assert.equal(JSON.parse(sent.opts.body).include_answer, 'advanced');
  assert.deepEqual(out.phrases, ['Cats', 'Dogs', 'Rabbits', 'Hamsters']);
  assert.equal(out.sources[0].url, 'https://example.com');
});

test('searchSubject explains common failures', async () => {
  await assert.rejects(searchSubject('pets', { apiKey: '' }), /TAVILY_API_KEY/);
  const fail = (status) => async () => ({ ok: false, status });
  await assert.rejects(searchSubject('pets', { apiKey: 'k', fetchImpl: fail(401) }), /rejected the API key/);
  await assert.rejects(searchSubject('pets', { apiKey: 'k', fetchImpl: fail(432) }), /run out of credits/);
});

test('searchNews asks for recent news and widens to a week when the day is thin', async () => {
  const bodies = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    const answer = body.time_range === 'day' ? 'Mars Rover' : 'Mars Rover, Winter Storm, Super Bowl, Taylor Swift, Nobel Prize, and Paris';
    return { ok: true, json: async () => ({ answer, results: [{ title: 'Headline', url: 'https://news.example.com/a' }] }) };
  };
  const out = await searchNews('', { apiKey: 'k', fetchImpl });
  assert.deepEqual(bodies.map((b) => [b.topic, b.time_range]), [['news', 'day'], ['news', 'week']]);
  assert.match(bodies[0].query, /latest news headlines/);
  assert.deepEqual(out.phrases, ['Mars Rover', 'Winter Storm', 'Super Bowl', 'Taylor Swift', 'Nobel Prize', 'Paris']);
});

test('searchNews uses the focus and stops after one search when the day has enough', async () => {
  const bodies = [];
  const fetchImpl = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ answer: 'Lakers, Celtics, Warriors, Knicks, Heat', results: [] }) };
  };
  await searchNews('basketball', { apiKey: 'k', fetchImpl });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0].query, /latest basketball news/);
});

test('news items come with clues, in several separator styles', () => {
  const text = [
    'Here is what people are talking about:',
    '1. **Artemis Launch** — NASA moon rocket lifts off',
    '2. Winter Storm Blair - snow buries the East Coast [1]',
    '- Golden Globes: Hollywood awards night',
    'Mount Etna | volcano erupts in Sicily',
  ].join('\n');
  assert.deepEqual(extractNewsItems(text), [
    { phrase: 'Artemis Launch', hint: 'NASA moon rocket lifts off' },
    { phrase: 'Winter Storm Blair', hint: 'snow buries the East Coast' },
    { phrase: 'Golden Globes', hint: 'Hollywood awards night' },
    { phrase: 'Mount Etna', hint: 'volcano erupts in Sicily' },
  ]);
});

test('clues that give the answer away are dropped', () => {
  assert.equal(cleanHint('Huge winter storm hits', 'Winter Storm Blair'), '');
  assert.equal(cleanHint('Snow buries the coast', 'Winter Storm Blair'), 'Snow buries the coast');
  assert.equal(cleanHint('a clue that is far far too long to fit on the overlay nicely', 'X'), '');
});

test('news answers without clues still give phrases', () => {
  assert.deepEqual(extractNewsItems('Artemis Launch, Golden Globes, Mount Etna, and Lunar Eclipse'),
    ['Artemis Launch', 'Golden Globes', 'Mount Etna', 'Lunar Eclipse'].map((phrase) => ({ phrase, hint: '' })));
});

test('searchClues matches clues back to the saved phrases and drops give-aways', async () => {
  let body;
  const fetchImpl = async (url, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ answer: '1. LeBron James — Lakers star, four-time champion\n2. Stephen Curry — Warriors sharpshooter\n3. Larry Bird — Larry Legend of Boston\n4. Somebody Else — not asked for', results: [] }) };
  };
  const clues = await searchClues(['LeBron James', 'Stephen Curry', 'Larry Bird'], 'Basketball', { apiKey: 'k', fetchImpl });
  assert.match(body.query, /Basketball/);
  assert.equal(body.topic, undefined);
  assert.deepEqual([...clues], [['LEBRON JAMES', 'Lakers star, four-time champion'], ['STEPHEN CURRY', 'Warriors sharpshooter']]);
});
