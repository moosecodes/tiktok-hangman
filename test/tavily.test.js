import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPhrases, searchSubject } from '../src/tavily.js';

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
