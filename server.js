import { createServer } from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { extname, join, normalize as normalizePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { HangmanGame } from './src/game.js';
import { TikTokChat } from './src/tiktok.js';
import { loadJson, debouncedSaver, phraseBag } from './src/store.js';
import { searchSubject, searchNews, searchClues } from './src/tavily.js';
import { LocalLLM } from './src/llm.js';
import { Cohost } from './src/cohost.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT) || 3100;
// Localhost only by default: anyone who can reach the control panel can run the game.
const HOST = process.env.HOST || '127.0.0.1';
const LEADERBOARD = join(ROOT, 'data', 'leaderboard.json');
const SESSION = join(ROOT, 'data', 'session.json');
const SETTINGS = join(ROOT, 'data', 'settings.json');

const saved = loadJson(SETTINGS, {});
const PHRASES = join(ROOT, 'data', 'phrases.json');
const phrases = loadJson(PHRASES, {});
async function savePhrases() {
  await writeFile(`${PHRASES}.tmp`, JSON.stringify(phrases, null, 2) + '\n');
  await rename(`${PHRASES}.tmp`, PHRASES);
}
// Subjects to draw random rounds from; null means all of them.
let enabledCategories = Array.isArray(saved.categories)
  ? saved.categories.filter((c) => c in phrases)
  : null;
if (enabledCategories?.length === 0) enabledCategories = null;

const game = new HangmanGame({
  pickPhrase: phraseBag(phrases, () => enabledCategories),
  settings: saved.settings,
  allTime: loadJson(LEADERBOARD, {}),
  session: loadJson(SESSION, {}),
});
for (const id of saved.banned ?? []) game.banned.add(id);

const saveScores = debouncedSaver(LEADERBOARD, () => game.allTime);
const saveSettings = debouncedSaver(SETTINGS, () => ({
  settings: game.settings,
  banned: [...game.banned],
  categories: enabledCategories,
  tiktokUsername: tiktok.username,
  ai,
}));
const saveSession = debouncedSaver(SESSION, () => game.session);

// AI co-host (a local Ollama model): commentary lines and written hints.
// Both can be switched off in the control panel.
const ai = { commentary: true, riddles: true, ...(saved.ai ?? {}) };
const llm = new LocalLLM();
const cohost = new Cohost({
  game,
  llm,
  options: () => ai,
  say: (text) => {
    console.log(`[ai] ${text}`);
    broadcast({ type: 'commentary', text });
  },
});
game.on('scores', () => { saveScores(); saveSession(); });

const tiktok = new TikTokChat();
tiktok.on('chat', (user, text) => {
  const { result } = game.handleChat(user, text);
  console.log(`[chat] ${user.name} (@${user.id}): ${JSON.stringify(text)} -> ${result}`);
});
tiktok.on('status', (s) => console.log(`[tiktok] ${s.state}${s.username ? ` @${s.username}` : ''}${s.message ? `: ${s.message}` : ''}`));

// ---------- static files ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const ROUTES = { '/': '/control.html', '/control': '/control.html', '/overlay': '/overlay.html' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = ROUTES[url.pathname] ?? url.pathname;
  const file = normalizePath(join(ROOT, 'public', path));
  if (!file.startsWith(join(ROOT, 'public'))) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

// ---------- websocket ----------

const wss = new WebSocketServer({ server, path: '/ws' });
const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

function stateFor(ws) {
  if (ws.role !== 'control') return game.publicState();
  const categories = Object.entries(phrases).map(([name, list]) => ({
    name, count: list.length, enabled: !enabledCategories || enabledCategories.includes(name),
    clues: list.filter((p) => typeof p === 'object' && p.hint).length,
  }));
  return {
    ...game.controlState(), categories,
    tavilyReady: Boolean(process.env.TAVILY_API_KEY),
    ai: { ready: llm.ready, model: llm.model, status: llm.status.state, message: llm.status.message, ...ai },
  };
}
function broadcastState() {
  for (const ws of wss.clients) send(ws, { type: 'state', state: stateFor(ws) });
}
function broadcast(msg, role) {
  for (const ws of wss.clients) if (!role || ws.role === role) send(ws, msg);
}

game.on('change', broadcastState);
game.on('event', (event) => broadcast({ type: 'event', event }));
tiktok.on('status', (status) => broadcast({ type: 'tiktok', status }, 'control'));

const commands = {
  newRound: ({ phrase, category, hint }) => game.newRound(phrase, category, hint),
  hint: () => game.hint(), // reveal a letter
  // The AI's written hint, vague to specific (three per round).
  riddle: async () => {
    if (!ai.riddles) throw new Error('AI hints are switched off');
    const hint = await cohost.nextHint();
    console.log(`[ai] hint ${hint.number}/${hint.total}: ${hint.text}`);
    broadcastState(); // the model's status may have changed
    return hint;
  },
  aiSettings: ({ commentary, riddles }) => {
    if (typeof commentary === 'boolean') ai.commentary = commentary;
    if (typeof riddles === 'boolean') ai.riddles = riddles;
    saveSettings();
    broadcastState();
  },
  reveal: () => game.reveal(),
  settings: ({ settings }) => { game.updateSettings(settings ?? {}); saveSettings(); },
  ban: ({ user }) => { game.ban(user); saveSettings(); },
  unban: ({ user }) => { game.unban(user); saveSettings(); },
  resetSession: () => game.resetSession(),
  categories: ({ categories }) => {
    const chosen = (Array.isArray(categories) ? categories : []).filter((c) => c in phrases);
    if (chosen.length === 0) throw new Error('Pick at least one subject');
    enabledCategories = chosen.length === Object.keys(phrases).length ? null : chosen;
    saveSettings();
    broadcastState();
  },
  // Search the web for phrases. Nothing is saved: the host reviews them first.
  searchSubject: async ({ topic }, ws) => {
    console.log(`[tavily] searching: ${JSON.stringify(String(topic ?? ''))}`);
    const result = await searchSubject(topic, { apiKey: process.env.TAVILY_API_KEY });
    send(ws, { type: 'searchResult', topic, ...result });
  },
  // Phrases from the latest news. Also reviewed by the host before use.
  searchNews: async ({ focus }, ws) => {
    console.log(`[tavily] news search${focus ? `: ${JSON.stringify(String(focus))}` : ''}`);
    const result = await searchNews(focus, { apiKey: process.env.TAVILY_API_KEY });
    const day = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const title = String(focus ?? '').trim().replace(/\b\w/g, (c) => c.toUpperCase());
    send(ws, { type: 'searchResult', news: true, topic: title ? `${title} News ${day}` : `In the News ${day}`, ...result });
  },
  // Save a subject (new, or add phrases to an existing one).
  addSubject: async ({ name, phrases: list }) => {
    name = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40) throw new Error('Give the subject a name (up to 40 characters)');
    // Each entry is "Phrase" or { phrase, hint }; stored the same way.
    const textOf = (p) => (typeof p === 'string' ? p : p.phrase);
    const seen = new Set();
    const clean = [];
    for (const item of Array.isArray(list) ? list : []) {
      const phrase = String((typeof item === 'string' ? item : item?.phrase) ?? '').trim().replace(/\s+/g, ' ');
      const hint = typeof item === 'string' ? '' : String(item?.hint ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
      if (!/[a-z]/i.test(phrase) || phrase.length > 40 || seen.has(phrase.toUpperCase())) continue;
      seen.add(phrase.toUpperCase());
      clean.push(hint ? { phrase, hint } : phrase);
    }
    if (clean.length === 0) throw new Error('Pick at least one phrase');
    const existing = Object.keys(phrases).find((c) => c.toLowerCase() === name.toLowerCase());
    if (existing) {
      const have = new Set(phrases[existing].map((p) => textOf(p).toUpperCase()));
      phrases[existing].push(...clean.filter((p) => !have.has(textOf(p).toUpperCase())));
    } else {
      phrases[name] = clean;
      if (enabledCategories) enabledCategories.push(name); // a new subject starts ticked
    }
    await savePhrases();
    saveSettings();
    broadcastState();
    return { name: existing ?? name, count: clean.length };
  },
  // Ask Tavily for clues for a saved subject's phrases that don't have one.
  addClues: async ({ name }, ws) => {
    const list = phrases[name];
    if (!list) throw new Error('No such subject');
    const textOf = (p) => (typeof p === 'string' ? p : p.phrase);
    const missing = list.filter((p) => typeof p === 'string' || !p.hint).map(textOf);
    if (missing.length === 0) throw new Error(`Every phrase in "${name}" already has a clue`);
    console.log(`[tavily] clues for ${JSON.stringify(name)} (${missing.length} phrases)`);
    const clues = await searchClues(missing, name, { apiKey: process.env.TAVILY_API_KEY });
    phrases[name] = list.map((p) => {
      const clue = clues.get(textOf(p).toUpperCase());
      return clue ? { phrase: textOf(p), hint: clue } : p;
    });
    // The round on screen may be one of these phrases: show its clue now.
    const r = game.round;
    if (r && !r.hint && r.category === name) {
      const clue = [...clues].find(([k]) => k === r.phrase)?.[1];
      if (clue) { r.hint = clue; game.changed(); }
    }
    await savePhrases();
    broadcastState();
    send(ws, { type: 'cluesAdded', name, added: clues.size, missing: missing.length });
  },
  removeSubject: async ({ name }) => {
    if (!(name in phrases)) throw new Error('No such subject');
    if (Object.keys(phrases).length === 1) throw new Error("You can't remove the last subject");
    delete phrases[name];
    if (enabledCategories) {
      enabledCategories = enabledCategories.filter((c) => c !== name);
      if (enabledCategories.length === 0) enabledCategories = null;
    }
    await savePhrases();
    saveSettings();
    broadcastState();
  },
  soundTest: () => broadcast({ type: 'event', event: { type: 'soundTest' } }, 'overlay'),
  hostGuess: ({ letter }) => {
    const name = tiktok.username || saved.tiktokUsername; // score the host under their TikTok name
    return game.hostGuess(letter, name ? { id: name.toLowerCase(), name } : undefined);
  },
  chat: ({ name, text }) => {
    const id = String(name || 'tester').trim().replace(/^@/, '') || 'tester';
    return game.handleChat({ id, name: id }, String(text ?? ''));
  },
  connect: ({ username }) => { tiktok.connect(username); saved.tiktokUsername = tiktok.username; saveSettings(); },
  disconnect: () => tiktok.disconnect(),
};

wss.on('connection', (ws) => {
  ws.role = 'overlay';
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'hello') {
      ws.role = msg.role === 'control' ? 'control' : 'overlay';
      send(ws, { type: 'state', state: stateFor(ws) });
      if (ws.role === 'control') send(ws, { type: 'tiktok', status: tiktok.status, lastUsername: saved.tiktokUsername ?? '' });
      return;
    }
    // The overlay may only guess letters (its clickable keyboard); everything else is control-panel only.
    const allowed = ws.role === 'control' || msg.cmd === 'hostGuess';
    if (msg.type === 'cmd' && allowed && commands[msg.cmd]) {
      Promise.resolve()
        .then(() => commands[msg.cmd](msg, ws))
        .then((result) => {
          if (msg.cmd === 'chat') send(ws, { type: 'chatResult', result });
          if (msg.cmd === 'addSubject') send(ws, { type: 'subjectSaved', ...result });
          if (msg.cmd === 'riddle') send(ws, { type: 'riddleShown', ...result });
        })
        .catch((err) => {
          send(ws, { type: 'error', message: err.message, cmd: msg.cmd });
          if (!(err.message ?? '').startsWith('Pick') && msg.cmd !== 'chat') console.warn(`[${msg.cmd}]`, err.message);
        });
    }
  });
});

// ---------- start ----------

game.newRound();
server.listen(PORT, HOST, () => {
  const base = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
  console.log(`\n  Hangman is running.\n`);
  console.log(`  Control panel:  ${base}/control`);
  console.log(`  Stream overlay: ${base}/overlay`);
  console.log(`  TikTok signing: ${process.env.EULER_API_KEY ? 'your Euler Stream key' : 'shared free pool'}`);
  console.log(`  AI co-host:     ${llm.enabled ? `Ollama, ${llm.model}` : 'off'}\n`);
  watchLlm();
});

// Check Ollama now and every 30 seconds, and tell the control panel when that changes.
function watchLlm() {
  if (!llm.enabled) return;
  let last = null;
  const check = async () => {
    const { state, message } = await llm.check();
    if (state !== last) {
      console.log(`[ai] ${state === 'ready' ? `ready: Ollama, ${llm.model}` : message}`);
      last = state;
      if (state === 'ready') llm.warm();
      broadcastState();
    }
  };
  check();
  setInterval(check, 30_000).unref();
}

function shutdown() {
  saveScores.flush();
  saveSession.flush();
  saveSettings.flush();
  tiktok.disconnect();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
