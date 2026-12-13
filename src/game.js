import { EventEmitter } from 'node:events';

/**
 * Plain ASCII version of chat text: full-width letters (Ａ) become A and
 * accents are dropped (é -> e), so phone keyboards can't trip anyone up.
 */
export function plain(text) {
  return String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Letters only, uppercased: used to compare solve attempts with the answer. */
export function normalize(text) {
  return plain(text).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Number of single-letter edits (insert, delete, change) between two strings. */
export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Does this chat text solve the answer? Small typos are forgiven, since chat is
 * typed fast on phones: 1 for answers of 5-11 letters, 2 for 12 or more.
 */
export function solves(text, answer) {
  const g = normalize(text), a = normalize(answer);
  if (!g || !a) return false;
  const allowed = a.length >= 12 ? 2 : a.length >= 5 ? 1 : 0;
  return Math.abs(g.length - a.length) <= allowed && editDistance(g, a) <= allowed;
}

/**
 * Turn a chat message into a guess, or null if it is ordinary chat.
 *   "e", "E", "!e", "!g e", "E!", "e 😂"  -> letter guess (any case)
 *   "!solve some phrase"                 -> solve attempt (counts even when wrong)
 *   the answer typed                     -> solve attempt (other chatter is ignored)
 */
export function parseMessage(text, answer) {
  const t = plain(text).trim();
  // For letter guesses, ignore punctuation and emoji around the letter.
  const bang = t.startsWith('!') ? '!' : '';
  const bare = bang + t.slice(bang.length).replace(/[^a-z0-9\s]/gi, '').trim().replace(/\s+/g, ' ');
  let m = bare.match(/^!?(?:g(?:uess)?\s+)?([a-z])$/i);
  if (m) return { kind: 'letter', letter: m[1].toUpperCase() };
  m = t.match(/^!(?:solve|s)\s+(.+)$/i);
  if (m) return { kind: 'solve', guess: m[1] };
  if (answer && normalize(t).length > 1 && solves(t, answer)) {
    return { kind: 'solve', guess: t };
  }
  return null;
}

export const DEFAULT_SETTINGS = {
  maxLives: 6,       // wrong letters allowed per round
  cooldownSec: 2,    // per-viewer wait between guesses
  autoNextSec: 10,   // start the next round automatically (0 = wait for host)
};

const FEED_SIZE = 6;

export class HangmanGame extends EventEmitter {
  /**
   * @param {object} opts
   * @param {() => {phrase: string, category: string}} opts.pickPhrase
   * @param {object} [opts.settings]
   * @param {object} [opts.allTime] persisted leaderboard: { [userId]: {name, points, wins} }
   * @param {object} [opts.session] this stream's scores, same shape (kept across restarts)
   * @param {() => number} [opts.now]
   */
  constructor({ pickPhrase, settings = {}, allTime = {}, session = {}, now = Date.now }) {
    super();
    this.pickPhrase = pickPhrase;
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.now = now;
    this.allTime = allTime;
    this.session = session;     // userId -> {name, points, wins}
    this.lastGuessAt = new Map();
    this.banned = new Set();
    this.feed = [];
    this.roundNumber = 0;
    this.round = null;
    this.nextTimer = null;
    this.nextAt = null;
  }

  // ---------- rounds ----------

  /** Start a round with this phrase, or a random one. `hint` is an optional clue shown with the category. */
  newRound(phrase, category, hint) {
    if (!phrase) ({ phrase, category, hint } = this.pickPhrase());
    phrase = String(phrase).trim().replace(/\s+/g, ' ').toUpperCase();
    if (!/[A-Z]/.test(phrase)) throw new Error('Phrase needs at least one letter');
    this.clearNextTimer();
    this.roundNumber += 1;
    this.round = {
      phrase,
      category: (category || 'Mystery').trim(),
      hint: String(hint ?? '').trim().slice(0, 60),
      guessed: new Set(),
      wrong: [],
      status: 'playing',
      winner: null,
      riddles: [], // the AI's hints shown so far, vague to specific
    };
    this.feed = [];
    this.changed();
  }

  /**
   * The host clicked a letter on the overlay. It counts and scores like a chat
   * guess, with no cooldown.
   * @param {{id: string, name: string}} [host]
   */
  hostGuess(letter, host = { id: 'host', name: 'Host' }) {
    const r = this.round;
    letter = String(letter).toUpperCase();
    if (!r || r.status !== 'playing') return { result: 'not-playing' };
    if (!/^[A-Z]$/.test(letter)) return { result: 'ignored' };
    if (r.guessed.has(letter)) return { result: 'duplicate' };
    this.addPoints(host, 0); // on the scoreboard from the first guess
    return this.guessLetter(host, letter);
  }

  /** Host hint: reveal one random hidden letter. Costs no life, scores no points. */
  hint() {
    const r = this.round;
    if (!r || r.status !== 'playing') return;
    const hidden = [...new Set(r.phrase.replace(/[^A-Z]/g, ''))].filter((l) => !r.guessed.has(l));
    if (hidden.length === 0) return;
    const letter = hidden[Math.floor(Math.random() * hidden.length)];
    r.guessed.add(letter);
    this.pushFeed({ type: 'hint', letter });
    this.emitEvent({ type: 'hint', letter });
    if (this.isSolved()) this.finish('won', null);
    else this.changed();
  }

  /** Show a written hint on the overlay (from the AI co-host). Costs no life, scores no points. */
  showRiddle(text) {
    const r = this.round;
    if (!r || r.status !== 'playing') return false;
    r.riddles.push(String(text));
    this.emitEvent({ type: 'riddle', text: String(text), number: r.riddles.length });
    this.changed();
    return true;
  }

  /** Host gives up on the round: reveal the answer, nobody wins. */
  reveal() {
    if (this.round?.status === 'playing') this.finish('lost', null);
  }

  finish(status, winner) {
    const r = this.round;
    r.status = status;
    r.winner = winner;
    if (winner) this.addPoints(winner, 0, true);
    this.emitEvent({ type: status, user: winner?.name ?? null, userId: winner?.id ?? null, phrase: r.phrase });
    this.scheduleNext();
    this.changed();
  }

  scheduleNext() {
    this.clearNextTimer();
    const sec = this.settings.autoNextSec;
    if (sec > 0) {
      this.nextAt = this.now() + sec * 1000;
      this.nextTimer = setTimeout(() => this.newRound(), sec * 1000);
    }
  }

  clearNextTimer() {
    if (this.nextTimer) clearTimeout(this.nextTimer);
    this.nextTimer = null;
    this.nextAt = null;
  }

  isSolved() {
    const r = this.round;
    return [...r.phrase].every((c) => !/[A-Z]/.test(c) || r.guessed.has(c));
  }

  // ---------- chat ----------

  /**
   * Feed one chat message in. Returns what happened (for tests / logging).
   * @param {{id: string, name: string}} user
   */
  handleChat(user, text) {
    const r = this.round;
    if (!r || r.status !== 'playing') return { result: 'not-playing' };
    if (this.banned.has(user.id.toLowerCase())) return { result: 'banned' };

    const guess = parseMessage(text, r.phrase);
    if (!guess) return { result: 'ignored' };

    const t = this.now();
    const last = this.lastGuessAt.get(user.id) ?? -Infinity;
    if (t - last < this.settings.cooldownSec * 1000) return { result: 'cooldown' };

    if (guess.kind === 'letter') {
      // Already guessed: ignore quietly, so stream delay doesn't punish anyone.
      if (r.guessed.has(guess.letter)) return { result: 'duplicate' };
      this.lastGuessAt.set(user.id, t);
      this.addPoints(user, 0); // everyone who plays gets a row on the scoreboard
      return this.guessLetter(user, guess.letter);
    }
    this.lastGuessAt.set(user.id, t);
    this.addPoints(user, 0);
    return this.trySolve(user, guess.guess);
  }

  guessLetter(user, letter) {
    const r = this.round;
    r.guessed.add(letter);
    const count = [...r.phrase].filter((c) => c === letter).length;

    if (count > 0) {
      this.addPoints(user, count);
      this.pushFeed({ type: 'correct', user: user.name, letter, count });
      this.emitEvent({ type: 'correct', user: user.name, userId: user.id, letter, count });
      if (this.isSolved()) {
        this.addPoints(user, 5); // bonus for the final letter
        this.finish('won', user);
      } else this.changed();
      return { result: 'correct', count };
    }

    r.wrong.push(letter);
    this.pushFeed({ type: 'wrong', user: user.name, letter });
    this.emitEvent({ type: 'wrong', user: user.name, letter });
    if (r.wrong.length >= this.settings.maxLives) this.finish('lost', null);
    else this.changed();
    return { result: 'wrong' };
  }

  trySolve(user, guess) {
    const r = this.round;
    if (solves(guess, r.phrase)) {
      const hidden = [...r.phrase].filter((c) => /[A-Z]/.test(c) && !r.guessed.has(c)).length;
      for (const c of r.phrase) if (/[A-Z]/.test(c)) r.guessed.add(c);
      this.addPoints(user, 5 + hidden);
      this.pushFeed({ type: 'solved', user: user.name });
      this.finish('won', user);
      return { result: 'solved' };
    }
    // Wrong solves cost no life: with a small chat, guessing should feel safe.
    this.pushFeed({ type: 'solve-fail', user: user.name });
    this.emitEvent({ type: 'solve-fail', user: user.name });
    this.changed();
    return { result: 'solve-fail' };
  }

  // ---------- scores ----------

  addPoints(user, points, win = false) {
    for (const board of [this.session, this.allTime]) {
      const row = (board[user.id] ??= { name: user.name, points: 0, wins: 0 });
      row.name = user.name;
      row.points += points;
      if (win) row.wins += 1;
    }
    this.emit('scores');
  }

  resetSession() {
    this.session = {};
    this.emit('scores');
    this.changed();
  }

  // ---------- moderation / settings ----------

  ban(id) { this.banned.add(String(id).toLowerCase().replace(/^@/, '')); this.changed(); }
  unban(id) { this.banned.delete(String(id).toLowerCase().replace(/^@/, '')); this.changed(); }

  updateSettings(patch) {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (patch[key] === undefined) continue;
      const n = Number(patch[key]);
      if (Number.isFinite(n) && n >= 0) this.settings[key] = key === 'maxLives' ? Math.max(1, Math.round(n)) : n;
    }
    this.changed();
  }

  // ---------- output ----------

  pushFeed(item) {
    this.feed.unshift({ ...item, at: this.now() });
    this.feed.length = Math.min(this.feed.length, FEED_SIZE);
  }

  emitEvent(event) { this.emit('event', event); }
  changed() { this.emit('change'); }

  static top(board, n) {
    return Object.entries(board)
      .map(([id, row]) => ({ id, ...row }))
      .sort((a, b) => b.points - a.points || b.wins - a.wins)
      .slice(0, n);
  }

  /** What viewers may see. Never contains hidden letters while a round is playing. */
  publicState() {
    const r = this.round;
    const reveal = r && r.status !== 'playing';
    return {
      roundNumber: this.roundNumber,
      status: r?.status ?? 'idle',
      category: r?.category ?? null,
      hint: r?.hint || null,
      riddles: r?.riddles ?? [],
      // null marks a hidden letter
      masked: r ? [...r.phrase].map((c) => (/[A-Z]/.test(c) && !r.guessed.has(c) && !reveal ? null : c)) : [],
      missed: r && reveal ? [...r.phrase].map((c) => /[A-Z]/.test(c) && !r.guessed.has(c)) : [],
      guessed: r ? [...r.guessed] : [],
      wrong: r ? r.wrong : [],
      maxLives: this.settings.maxLives,
      winner: r?.winner?.name ?? null,
      feed: this.feed,
      leaderboard: HangmanGame.top(this.session, 100),
      nextAt: this.nextAt,
    };
  }

  /** What the host's control panel sees. */
  controlState() {
    return {
      ...this.publicState(),
      answer: this.round?.phrase ?? null,
      settings: this.settings,
      banned: [...this.banned],
      allTime: HangmanGame.top(this.allTime, 20),
      sessionBoard: HangmanGame.top(this.session, 100),
    };
  }
}
