import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HangmanGame, parseMessage } from '../src/game.js';

function makeGame(phrase = 'Piece of Cake', settings = {}) {
  let t = 0;
  const game = new HangmanGame({
    pickPhrase: () => ({ phrase, category: 'Sayings' }),
    settings: { autoNextSec: 0, cooldownSec: 2, ...settings },
    now: () => t,
  });
  game.newRound();
  return { game, tick: (ms) => { t += ms; } };
}
const alice = { id: 'alice', name: 'Alice' };
const bob = { id: 'bob', name: 'Bob' };

test('parses letters, solve commands, and ignores chatter', () => {
  assert.deepEqual(parseMessage('e'), { kind: 'letter', letter: 'E' });
  assert.deepEqual(parseMessage(' !G x '), { kind: 'letter', letter: 'X' });
  assert.deepEqual(parseMessage('!solve piece of cake'), { kind: 'solve', guess: 'piece of cake' });
  assert.deepEqual(parseMessage('piece of cake!!', 'PIECE OF CAKE'), { kind: 'solve', guess: 'piece of cake!!' });
  assert.equal(parseMessage('hello everyone', 'PIECE OF CAKE'), null);
  assert.equal(parseMessage('ee'), null);
});

test('correct letter scores once per occurrence', () => {
  const { game } = makeGame();
  assert.deepEqual(game.handleChat(alice, 'e'), { result: 'correct', count: 3 });
  assert.equal(game.session.alice.points, 3);
});

test('wrong letters cost lives and end the round', () => {
  const { game, tick } = makeGame('Hi', { maxLives: 2 });
  assert.equal(game.handleChat(alice, 'z').result, 'wrong');
  tick(5000);
  assert.equal(game.handleChat(alice, 'q').result, 'wrong');
  assert.equal(game.round.status, 'lost');
  assert.equal(game.handleChat(bob, 'h').result, 'not-playing');
});

test('duplicates are ignored and cooldown applies per user', () => {
  const { game, tick } = makeGame();
  game.handleChat(alice, 'e');
  assert.equal(game.handleChat(bob, 'e').result, 'duplicate');
  assert.equal(game.handleChat(alice, 'p').result, 'cooldown');
  assert.equal(game.handleChat(bob, 'p').result, 'correct');
  tick(2000);
  assert.equal(game.handleChat(alice, 'c').result, 'correct');
});

test('typing the answer solves and gives a bonus', () => {
  const { game } = makeGame();
  assert.equal(game.handleChat(alice, 'PIECE OF CAKE').result, 'solved');
  assert.equal(game.round.status, 'won');
  assert.equal(game.round.winner, alice);
  assert.equal(game.session.alice.wins, 1);
  assert.ok(game.session.alice.points > 5);
});

test('wrong !solve costs no life', () => {
  const { game } = makeGame();
  assert.equal(game.handleChat(alice, '!solve slice of pie').result, 'solve-fail');
  assert.equal(game.round.wrong.length, 0);
});

test('last letter wins the round', () => {
  const { game, tick } = makeGame('Aha');
  game.handleChat(alice, 'a');
  tick(5000);
  assert.equal(game.handleChat(bob, 'h').result, 'correct');
  assert.equal(game.round.status, 'won');
  assert.equal(game.round.winner, bob);
});

test('public state never leaks hidden letters', () => {
  const { game } = makeGame('Secret Word');
  game.handleChat(alice, 'e');
  const s = game.publicState();
  assert.equal(JSON.stringify(s).includes('SECRET'), false);
  assert.equal(s.masked.filter((c) => c === null).length, 8);
  assert.equal(game.controlState().answer, 'SECRET WORD');
});

test('banned users are ignored', () => {
  const { game } = makeGame();
  game.ban('@Alice');
  assert.equal(game.handleChat(alice, 'e').result, 'banned');
});

test('solving forgives small typos', () => {
  const { game } = makeGame('Hot Air Balloon');
  assert.equal(game.handleChat(alice, 'Hot air ballon').result, 'solved');
});

test('typo allowance scales with answer length', async () => {
  const { solves } = await import('../src/game.js');
  assert.equal(solves('hot air ballon', 'HOT AIR BALLOON'), true);   // 1 off, 13 letters
  assert.equal(solves('hot ir ballon', 'HOT AIR BALLOON'), true);    // 2 off, 13 letters
  assert.equal(solves('ht ir ballon', 'HOT AIR BALLOON'), false);    // 3 off
  assert.equal(solves('pengin', 'PENGUIN'), true);                   // 1 off, 7 letters
  assert.equal(solves('pngin', 'PENGUIN'), false);                   // 2 off, 7 letters
  assert.equal(solves('cat', 'CAT'), true);
  assert.equal(solves('cot', 'CAT'), false);                         // short answers must be exact
  assert.equal(solves('hello everyone', 'HOT AIR BALLOON'), false);
});

test('letter guesses ignore case, punctuation, emoji, accents and full-width letters', () => {
  for (const [text, letter] of [['e', 'E'], ['E', 'E'], ['E!', 'E'], ['a.', 'A'], ['e 😂', 'E'], ['"t"', 'T'],
    ['!G e', 'E'], ['é', 'E'], ['Ａ', 'A'], ['！ｇ ｅ', 'E']]) {
    assert.deepEqual(parseMessage(text), { kind: 'letter', letter }, text);
  }
  for (const text of ['ok', 'lol', 'hi!', '😂', '!!', 'e e']) assert.equal(parseMessage(text), null, text);
});

test('solving ignores case and accents', () => {
  const { game } = makeGame('Cafe Latte');
  assert.equal(game.handleChat(alice, 'CAFÉ latte').result, 'solved');
});

test('everyone who makes a counted guess is on the scoreboard', () => {
  const { game, tick } = makeGame('Piece of Cake');
  game.handleChat(alice, 'z');            // wrong, still a player
  game.handleChat(bob, 'e');
  game.handleChat({ id: 'lurker', name: 'Lurker' }, 'hello'); // just chatting
  tick(5000);
  const board = game.publicState().leaderboard;
  assert.deepEqual(board.map((p) => [p.id, p.points]), [['bob', 3], ['alice', 0]]);
});

test('session scores can start from saved data', () => {
  const game = new HangmanGame({ pickPhrase: () => ({ phrase: 'Hi', category: 'x' }), session: { amy: { name: 'Amy', points: 7, wins: 1 } } });
  assert.equal(game.publicState().leaderboard[0].points, 7);
});

test('host guesses count and score like a player, without cooldown', () => {
  const { game } = makeGame('Aha', { maxLives: 2 });
  assert.equal(game.hostGuess('z').result, 'wrong');
  assert.equal(game.round.wrong.length, 1);
  assert.equal(game.hostGuess('Z').result, 'duplicate');
  assert.equal(game.hostGuess('a').result, 'correct');
  assert.equal(game.hostGuess('h').result, 'correct');
  assert.equal(game.round.status, 'won');
  assert.equal(game.round.winner.name, 'Host');
  assert.deepEqual(game.publicState().leaderboard.map((p) => [p.name, p.points, p.wins]), [['Host', 8, 1]]);
});

test('host can be scored under their own name', () => {
  const { game } = makeGame('Aha');
  game.hostGuess('a', { id: 'streamer', name: 'streamer' });
  assert.equal(game.publicState().leaderboard[0].name, 'streamer');
});

test('random phrases come only from the chosen subjects', async () => {
  const { phraseBag } = await import('../src/store.js');
  let enabled = ['Food'];
  const pick = phraseBag({ Food: ['Pizza', 'Taco'], Animals: ['Cat', 'Dog'] }, () => enabled);
  for (let i = 0; i < 6; i++) assert.equal(pick().category, 'Food');
  enabled = ['Animals'];
  for (let i = 0; i < 6; i++) assert.equal(pick().category, 'Animals');
  enabled = null;
  const seen = new Set(Array.from({ length: 4 }, () => pick().phrase));
  assert.equal(seen.size, 4); // all four, no repeats, before the bag refills
});

test('rounds can carry a clue, from the host or from a saved subject', async () => {
  const { game } = makeGame();
  game.newRound('Artemis Launch', 'In the News', 'NASA moon rocket');
  assert.equal(game.publicState().hint, 'NASA moon rocket');
  const { phraseBag } = await import('../src/store.js');
  const pick = phraseBag({ News: [{ phrase: 'Mount Etna', hint: 'Volcano in Sicily' }, 'Golden Globes'] });
  const drawn = [pick(), pick()].sort((a, b) => a.phrase.localeCompare(b.phrase));
  assert.deepEqual(drawn, [{ category: 'News', phrase: 'Golden Globes' }, { category: 'News', phrase: 'Mount Etna', hint: 'Volcano in Sicily' }]);
  game.newRound();
  assert.equal(game.publicState().hint, null);
});
