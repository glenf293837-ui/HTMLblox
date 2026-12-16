const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;

const GAMES_DIR = path.join(__dirname, 'games');
const DB_FILE = path.join(__dirname, 'games.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_FILE_SIZE = 500 * 1024;
const MAX_TOTAL_STORAGE = 3 * 1024 * 1024 * 1024;
const MAX_GAMES_COUNT = 5000;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_UPLOADS = 10;
const DEAD_GAME_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

if (!fs.existsSync(GAMES_DIR)) fs.mkdirSync(GAMES_DIR, { recursive: true });
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });

let games = [];
function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      games = JSON.parse(raw);
      if (!Array.isArray(games)) games = [];
    }
  } catch (err) {
    console.error('[DB] Ошибка чтения games.json:', err.message);
    games = [];
  }
}

function saveDB() {
  try {
    const tmpFile = DB_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(games, null, 2), 'utf8');
    fs.renameSync(tmpFile, DB_FILE);
  } catch (err) {
    console.error('[DB] Ошибка сохранения games.json:', err.message);
  }
}

loadDB();

const HTMLBLOX_SDK = `
<script>
(function(){
  const handlers = { msg: [], join: [], leave: [] };
  let me = null;
  const peers = new Set();

  window.HTMLblox = {
    get id() { return me; },
    get peers() { return [...peers]; },
    send(payload) { parent.postMessage({ type: 'htmlblox:send', payload }, '*'); },
    onMessage(cb) { handlers.msg.push(cb); },
    onJoin(cb) { handlers.join.push(cb); },
    onLeave(cb) { handlers.leave.push(cb); }
  };

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object') return;

    if (d.type === 'htmlblox:welcome') {
      me = d.id;
      d.peers.forEach(p => peers.add(p));
    } else if (d.type === 'htmlblox:msg') {
      const m = d.msg;
      if (m.type === 'join') {
        peers.add(m.id);
        handlers.join.forEach(f => f(m.id));
      } else if (m.type === 'leave') {
        peers.delete(m.id);
        handlers.leave.forEach(f => f(m.id));
      } else {
        handlers.msg.forEach(f => f(m, m.from));
      }
    }
  });

  parent.postMessage({ type: 'htmlblox:ready' }, '*');
})();
</script>
`;

function getStorageStats() {
  const totalSize = games.reduce((acc, g) => acc + (g.size || 0), 0);
  const totalSizeMB = +(totalSize / (1024 * 1024)).toFixed(2);
  const maxSizeMB = +(MAX_TOTAL_STORAGE / (1024 * 1024)).toFixed(0);
  const sizePercent = (totalSize / MAX_TOTAL_STORAGE) * 100;
  const countPercent = (games.length / MAX_GAMES_COUNT) * 100;
  const percentUsed = +Math.max(sizePercent, countPercent).toFixed(2);

  return {
    games: games.length,
    maxGames: MAX_GAMES_COUNT,
    totalSize,
    totalSizeMB,
    maxSizeMB,
    percentUsed
  };
}

function deleteGameById(id) {
  const idx = games.findIndex(g => g.id === id);
  if (idx === -1) return false;
  const game = games[idx];
  const filePath = path.join(GAMES_DIR, game.file);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (err) {
    console.error(`[CLEANUP] Не удалось удалить файл ${game.file}:`, err.message);
  }
  games.splice(idx, 1);
  return true;
}

function runCleanup(incomingBytes = 0) {
  const now = Date.now();
  let removed = 0;

  const deadGames = games.filter(g => g.plays === 0 && (now - g.createdAt) > DEAD_GAME_AGE_MS);
  for (const dg of deadGames) {
    if (deleteGameById(dg.id)) removed++;
  }

  while (
    games.length > 0 &&
    (games.length >= MAX_GAMES_COUNT ||
      games.reduce((s, g) => s + g.size, 0) + incomingBytes > MAX_TOTAL_STORAGE)
  ) {
    const sortedForEviction = [...games].sort((a, b) => {
      if (a.plays !== b.plays) return a.plays - b.plays;
      return a.createdAt - b.createdAt;
    });
    const victim = sortedForEviction[0];
    if (deleteGameById(victim.id)) {
      removed++;
      console.log(`[CLEANUP] Вытеснена игра "${victim.title}" (${victim.id}), plays=${victim.plays}`);
    } else {
      break;
    }
  }

  if (removed > 0) saveDB();

  const stats = getStorageStats();
  if (stats.percentUsed >= 90) {
    console.warn(
      `[WARNING] Хранилище заполнено на ${stats.percentUsed}% (${stats.totalSizeMB}/${stats.maxSizeMB} МБ, игр: ${stats.games}/${stats.maxGames})`
    );
  }
}

const cleanupTimer = setInterval(() => runCleanup(0), CLEANUP_INTERVAL_MS);
runCleanup(0);

const uploadHistory = new Map();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(req, res, next) {
  const ip = getClientIp(req);
  const now = Date.now();
  const timestamps = (uploadHistory.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);

  if (timestamps.length >= RATE_LIMIT_MAX_UPLOADS) {
    return res.status(429).json({
      error: `Превышен лимит загрузок: максимум ${RATE_LIMIT_MAX_UPLOADS} игр в час с одного IP.`
    });
  }

  req.clientIp = ip;
  req.rateTimestamps = timestamps;
  next();
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, GAMES_DIR),
  filename: (req, file, cb) => {
    const id = crypto.randomBytes(6).toString('hex');
    req.generatedGameId = id;
    cb(null, `${id}.html`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const isHtmlMime = file.mimetype === 'text/html' || file.mimetype === 'application/xhtml+xml';
    if (ext !== '.html' && !isHtmlMime) {
      return cb(new Error('Разрешены только файлы формата .html'));
    }
    cb(null, true);
  }
});

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(PUBLIC_DIR));

app.post('/api/upload', checkRateLimit, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'HTML-файл обязателен' });
  }

  const title = (req.body.title || '').trim().slice(0, 60);
  const description = (req.body.description || '').trim().slice(0, 300);
  const author = (req.body.author || 'Аноним').trim().slice(0, 30) || 'Аноним';

  if (!title) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Укажите название игры' });
  }

  runCleanup(req.file.size);

  const gameObj = {
    id: req.generatedGameId,
    title,
    description,
    author,
    file: req.file.filename,
    size: req.file.size,
    createdAt: Date.now(),
    plays: 0
  };

  games.push(gameObj);
  saveDB();

  req.rateTimestamps.push(Date.now());
  uploadHistory.set(req.clientIp, req.rateTimestamps);

  const { file, ...publicGame } = gameObj;
  res.status(201).json(publicGame);
});

app.get('/api/games', (req, res) => {
  const list = [...games]
    .sort((a, b) => b.plays - a.plays || b.createdAt - a.createdAt)
    .map(({ id, title, description, author, createdAt, plays, size }) => ({
      id,
      title,
      description,
      author,
      createdAt,
      plays,
      size
    }));
  res.json(list);
});

app.get('/api/games/:id', (req, res) => {
  const game = games.find(g => g.id === req.params.id);
  if (!game) {
    return res.status(404).json({ error: 'Игра не найдена' });
  }
  game.plays += 1;
  saveDB();

  const { file, ...publicGame } = game;
  res.json(publicGame);
});

app.get('/api/stats', (req, res) => {
  const { games: count, maxGames, totalSizeMB, maxSizeMB, percentUsed } = getStorageStats();
  res.json({ games: count, maxGames, totalSizeMB, maxSizeMB, percentUsed });
});

app.get('/games/:file', (req, res) => {
  const safeName = path.basename(req.params.file);
  if (!safeName.endsWith('.html')) {
    return res.status(400).send('Некорректное имя файла');
  }

  const filePath = path.join(GAMES_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Файл игры не найден');
  }

  let html = fs.readFileSync(filePath, 'utf8');
  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, `${HTMLBLOX_SDK}\n</body>`);
  } else {
    html += `\n${HTMLBLOX_SDK}`;
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(html);
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Файл слишком большой. Максимум — 500 КБ.' });
    }
    return res.status(400).json({ error: `Ошибка загрузки: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Ошибка сервера' });
  }
  next();
});

const rooms = new Map();

function getRoom(gameId) {
  if (!rooms.has(gameId)) {
    rooms.set(gameId, { nextPlayerId: 1, clients: new Map() });
  }
  return rooms.get(gameId);
}

function broadcastToRoom(room, data, excludePlayerId = null) {
  const raw = JSON.stringify(data);
  for (const [pid, clientWs] of room.clients.entries()) {
    if (pid !== excludePlayerId && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(raw);
    }
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const gameId = url.searchParams.get('game');

  if (!gameId || !games.some(g => g.id === gameId)) {
    ws.close(1008, 'Invalid or missing game ID');
    return;
  }

  const room = getRoom(gameId);
  const playerId = room.nextPlayerId++;
  const existingPeers = [...room.clients.keys()];

  room.clients.set(playerId, ws);

  ws.send(
    JSON.stringify({
      type: 'welcome',
      id: playerId,
      peers: existingPeers
    })
  );

  broadcastToRoom(room, { type: 'join', id: playerId }, playerId);

  ws.on('message', (rawData) => {
    let msg;
    try {
      msg = JSON.parse(rawData.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'welcome' || msg.type === 'join' || msg.type === 'leave') return;

    const outgoing = { ...msg, from: playerId };
    broadcastToRoom(room, outgoing, playerId);
  });

  ws.on('close', () => {
    room.clients.delete(playerId);
    broadcastToRoom(room, { type: 'leave', id: playerId }, playerId);
    if (room.clients.size === 0) {
      rooms.delete(gameId);
    }
  });
});

server.listen(PORT, () => {
  console.log(`[HTMLblox] Сервер запущен на http://localhost:${PORT}`);
});

process.on('SIGTERM', () => {
  console.log('[HTMLblox] Получен SIGTERM. Завершение работы...');
  clearInterval(cleanupTimer);
  saveDB();

  for (const client of wss.clients) {
    client.close(1001, 'Server shutting down');
  }

  server.close(() => {
    console.log('[HTMLblox] HTTP и WebSocket серверы остановлены.');
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 5000).unref();
});
