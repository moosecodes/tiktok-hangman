import { createServer } from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { extname, join, normalize as normalizePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { HangmanGame } from './src/game.js';
import { TikTokChat } from './src/tiktok.js';
import { loadJson, debouncedSaver, phraseBag } from './src/store.js';
import { searchSubject } from './src/tavily.js';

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
}));
const saveSession = debouncedSaver(SESSION, () => game.session);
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
  }));
  return { ...game.controlState(), categories, tavilyReady: Boolean(process.env.TAVILY_API_KEY) };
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
  newRound: ({ phrase, category }) => game.newRound(phrase, category),
  hint: () => game.hint(),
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
  // Save a subject (new, or add phrases to an existing one).
  addSubject: async ({ name, phrases: list }) => {
    name = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40) throw new Error('Give the subject a name (up to 40 characters)');
    const clean = [...new Set((Array.isArray(list) ? list : [])
      .map((p) => String(p).trim().replace(/\s+/g, ' '))
      .filter((p) => /[a-z]/i.test(p) && p.length <= 40))];
    if (clean.length === 0) throw new Error('Pick at least one phrase');
    const existing = Object.keys(phrases).find((c) => c.toLowerCase() === name.toLowerCase());
    if (existing) {
      const have = new Set(phrases[existing].map((p) => p.toUpperCase()));
      phrases[existing].push(...clean.filter((p) => !have.has(p.toUpperCase())));
    } else {
      phrases[name] = clean;
      if (enabledCategories) enabledCategories.push(name); // a new subject starts ticked
    }
    await savePhrases();
    saveSettings();
    broadcastState();
    return { name: existing ?? name, count: clean.length };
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
  console.log(`  Stream overlay: ${base}/overlay\n`);
});

function shutdown() {
  saveScores.flush();
  saveSession.flush();
  saveSettings.flush();
  tiktok.disconnect();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
