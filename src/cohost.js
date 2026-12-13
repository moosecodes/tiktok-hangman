/**
 * Decides when the AI co-host speaks, and hands out hints.
 *
 * Commentary is written only after key moments, and at most one line every
 * `gapSec` seconds mid-round (a round ending always gets a line, after a short
 * gap). Only one request runs at a time; a moment that comes in meanwhile is
 * skipped rather than queued, so lines never pile up behind the game.
 */
export class Cohost {
  /**
   * @param {object} opts
   * @param {import('./game.js').HangmanGame} opts.game
   * @param {import('./llm.js').LocalLLM} opts.llm
   * @param {(text: string) => void} opts.say          show a line on the overlay
   * @param {() => {commentary: boolean, riddles: boolean}} opts.options
   * @param {() => number} [opts.now]
   * @param {number} [opts.gapSec] seconds between mid-round lines
   */
  constructor({ game, llm, say, options, now = Date.now, gapSec = 20, log = console }) {
    Object.assign(this, { game, llm, say, options, now, gapSec, log });
    this.lastLineAt = -Infinity;
    this.busy = false;
    this.recent = [];
    this.streak = { round: 0, userId: null, count: 0 };
    this.hints = null; // { round, promise } for the current round
    this.failures = 0;
    game.on('event', (event) => this.onEvent(event));
  }

  /** Turn a game event into a moment worth a line, or null. */
  momentFor(event) {
    const g = this.game;
    const r = g.round;
    if (!r) return null;
    if (this.streak.round !== g.roundNumber) this.streak = { round: g.roundNumber, userId: null, count: 0 };

    switch (event.type) {
      case 'correct': {
        if (g.isSolved()) return null; // the round-won line follows straight away
        const s = this.streak;
        if (s.userId === event.userId) s.count += 1;
        else Object.assign(s, { userId: event.userId, count: 1 });
        if (s.count === 3) return { kind: 'streak', player: event.user, correctInARow: 3 };
        if (event.count >= 3) return { kind: 'big-reveal', player: event.user, letter: event.letter, timesInAnswer: event.count };
        return null;
      }
      case 'wrong': {
        const left = g.settings.maxLives - r.wrong.length;
        return left === 1 ? { kind: 'last-life', player: event.user, missedLetter: event.letter } : null;
      }
      case 'won':
        return { kind: 'round-won', player: event.user ?? undefined, end: true };
      case 'lost':
        return { kind: 'round-lost', end: true };
      default:
        return null;
    }
  }

  onEvent(event) {
    if (!this.llm.ready || !this.options().commentary) return;
    const moment = this.momentFor(event);
    if (!moment) return;
    const gap = moment.end ? 5 : this.gapSec;
    if (this.busy || this.now() - this.lastLineAt < gap * 1000) return;
    this.speak(moment).catch(() => {});
  }

  async speak({ end, ...moment }) {
    const g = this.game;
    const r = g.round;
    const roundNumber = g.roundNumber;
    const round = {
      category: r.category,
      livesLeft: g.settings.maxLives - r.wrong.length,
      ...(end ? { answer: r.phrase } : {}),
    };
    this.busy = true;
    this.lastLineAt = this.now();
    try {
      const line = await this.llm.commentary(moment, round, r.phrase, this.recent);
      // A mid-round line is stale once the next round has started.
      if (!line || (!end && g.roundNumber !== roundNumber)) return;
      this.recent = [...this.recent, line].slice(-5);
      this.lastLineAt = this.now();
      this.failures = 0;
      this.say(line);
    } catch (err) {
      // Say it once, not after every moment, if the key or network is broken.
      if (this.failures++ === 0) this.log.warn('[ai] commentary failed:', err.message);
    } finally {
      this.busy = false;
    }
  }

  /** Show the next hint for this round. Returns {text, number}. */
  async nextHint() {
    if (!this.llm.ready) {
      const status = await this.llm.check(); // it may have been started since the last check
      if (status.state !== 'ready') throw new Error(status.message || 'The AI co-host is not available');
    }
    const g = this.game;
    const r = g.round;
    if (!r || r.status !== 'playing') throw new Error('No round is being played');
    const roundNumber = g.roundNumber;
    if (this.hints?.round !== roundNumber) {
      const promise = this.llm.riddles(r.phrase, r.category);
      this.hints = { round: roundNumber, promise };
      promise.catch(() => { if (this.hints?.promise === promise) this.hints = null; }); // allow a retry
    }
    const hints = await this.hints.promise;
    if (g.roundNumber !== roundNumber || r.status !== 'playing') throw new Error('The round ended before the hint was ready');
    const text = hints[r.riddles.length];
    if (!text) throw new Error('No more hints this round. Reveal a letter instead');
    g.showRiddle(text);
    return { text, number: r.riddles.length, total: hints.length };
  }
}
