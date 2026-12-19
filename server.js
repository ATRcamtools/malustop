const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const CATEGORIES = [
  { id: 'nome', label: 'Nome', default: true },
  { id: 'animal', label: 'Animal', default: true },
  { id: 'fruta', label: 'Fruta', default: true },
  { id: 'cor', label: 'Cor', default: true },
  { id: 'carro', label: 'Marca / Carro', default: true },
  { id: 'objeto', label: 'Objeto', default: false },
  { id: 'comida', label: 'Comida', default: false },
  { id: 'lugar', label: 'Cidade, Estado, País', default: false }
];

const CUSTOM_CATS_FILE = path.join(__dirname, 'custom-categories.json');
let persistedCustomCategories = [];
try {
  if (fs.existsSync(CUSTOM_CATS_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(CUSTOM_CATS_FILE, 'utf8'));
    if (Array.isArray(parsed)) persistedCustomCategories = parsed;
  }
} catch {}

function savePersistedCustomCategories() {
  try {
    fs.writeFileSync(CUSTOM_CATS_FILE, JSON.stringify(persistedCustomCategories, null, 2), 'utf8');
  } catch {}
}

// Logs de partidas (visíveis apenas em /logs)
const LOGS_FILE = path.join(__dirname, 'game-logs.json');
let gameLogs = [];
try {
  if (fs.existsSync(LOGS_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'));
    if (Array.isArray(parsed)) gameLogs = parsed;
  }
} catch {}

function recordLog(entry) {
  const item = {
    id: crypto.randomUUID(),
    ts: Date.now(),
    ...entry
  };
  gameLogs.unshift(item);
  if (gameLogs.length > 500) gameLogs.length = 500;
  try {
    fs.writeFileSync(LOGS_FILE, JSON.stringify(gameLogs, null, 2), 'utf8');
  } catch {}
}

const PLAYER_COLORS = [
  '#8b5cf6', // Roxo
  '#ec4899', // Rosa
  '#06b6d4', // Ciano
  '#22c55e', // Verde
  '#f59e0b', // Laranja
  '#3b82f6', // Azul
  '#ef4444', // Vermelho
  '#14b8a6'  // Turquesa
];

const EASY_LETTERS = 'ABCDEFGHIJLMNOPQRSTUV'.split('');
const ALL_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVXYZ'.split('');

const rooms = new Map();
// Map<roomCode, Set<{ res, playerId }>>
const roomClients = new Map();

function getLocalIPv4s() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ name, address: net.address });
      }
    }
  }
  return ips;
}

function normalize(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function capitalizeWord(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function firstCharMatches(word, letter) {
  const n = normalize(word);
  const l = normalize(letter);
  return n.length > 0 && n[0] === l;
}

function sanitizeRoomCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function generateRoomCode() {
  const code = String(Math.floor(1000 + Math.random() * 9000));
  return rooms.has(code) ? generateRoomCode() : code;
}

function pickPlayerColor(room) {
  if (!room) return PLAYER_COLORS[0];
  const used = new Set(room.players.map(p => p.color));
  for (const c of PLAYER_COLORS) {
    if (!used.has(c)) return c;
  }
  return PLAYER_COLORS[room.players.length % PLAYER_COLORS.length];
}

function createRoom(code, hostPlayer) {
  const room = {
    code,
    hostId: hostPlayer.id,
    phase: 'lobby', // lobby | drawing | playing | review | finished
    round: 1,
    settings: {
      categories: CATEGORIES.filter(c => c.default).map(c => c.id),
      customCategories: [...persistedCustomCategories], // [{ id, label }]
      timeLimit: 240, // 4 min default; 0 = unlimited (só acaba no STOP)
      totalRounds: 4, // 2, 4, 6, 8, 10, 0 = livre
      includeHardLetters: false
    },
    usedLetters: [],
    currentLetter: '',
    roundEndsAt: null,
    stoppedBy: null,
    stoppedByPlayer: null,
    players: [hostPlayer],
    answers: {},
    validity: {},
    rejectedBy: {},
    roundScores: {},
    reviewCatIndex: 0,
    reviewSubPhase: 'category', // 'category' | 'summary'
    reviewOkIds: [],
    lastEventToast: null,
    messages: [],
    history: [],
    timerId: null,
    drawTimeoutId: null,
    updatedAt: Date.now()
  };
  rooms.set(code, room);
  roomClients.set(code, new Set());
  return room;
}

function getAllCategories(room) {
  return [...CATEGORIES, ...(room.settings.customCategories || [])];
}

function computeReviewScores(room) {
  const scores = {};
  const details = {}; // details[catId][playerId] = { text, valid, pts, duplicate }

  for (const p of room.players) {
    scores[p.id] = 0;
  }

  for (const catId of room.settings.categories) {
    details[catId] = {};
    const counts = new Map();
    let totalValidInCat = 0;

    // Count normalized valid answers for duplicate & sole-responder detection
    for (const p of room.players) {
      const raw = (room.answers[p.id] && room.answers[p.id][catId]) || '';
      const valid = !!(room.validity[p.id] && room.validity[p.id][catId]);
      if (valid) {
        totalValidInCat += 1;
        const key = normalize(raw);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }

    for (const p of room.players) {
      const raw = (room.answers[p.id] && room.answers[p.id][catId]) || '';
      const valid = !!(room.validity[p.id] && room.validity[p.id][catId]);
      const rej = (room.rejectedBy && room.rejectedBy[catId] && room.rejectedBy[catId][p.id]) || [];
      let pts = 0;
      let duplicate = false;
      let sole = false;
      if (valid) {
        const key = normalize(raw);
        duplicate = (counts.get(key) || 0) > 1;
        sole = totalValidInCat === 1 && room.players.length > 1;
        pts = duplicate ? 5 : sole ? 15 : 10;
      }
      scores[p.id] += pts;
      details[catId][p.id] = { text: raw, valid, pts, duplicate, sole, rejectedBy: rej };
    }
  }

  room.roundScores = scores;
  return { scores, details };
}

function serializeRoom(room) {
  const ips = getLocalIPv4s();
  const primaryIp = ips[0] ? ips[0].address : 'localhost';
  const review = room.phase === 'review' ? computeReviewScores(room) : null;

  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    round: room.round,
    settings: room.settings,
    categoriesCatalog: getAllCategories(room),
    currentLetter: room.currentLetter,
    drawPool: room.drawPool || [],
    usedLetters: room.usedLetters,
    roundEndsAt: room.roundEndsAt,
    serverNow: Date.now(),
    stoppedBy: room.stoppedBy,
    stoppedByPlayer: room.stoppedByPlayer || null,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      color: p.color,
      score: p.score,
      connected: isPlayerConnected(room.code, p.id),
      filledCount: countValidDraft(room, p.id)
    })),
    review,
    messages: (room.messages || []).slice(-100),
    reviewState: room.phase === 'review' ? {
      subPhase: room.reviewSubPhase,
      catIndex: room.reviewCatIndex,
      totalCats: room.settings.categories.length,
      currentCatId: room.settings.categories[room.reviewCatIndex] || null,
      okIds: room.reviewOkIds,
      lastToast: room.lastEventToast
    } : null,
    history: room.history,
    lanUrl: `http://${primaryIp}:${PORT}`,
    allUrls: ips.map(i => `http://${i.address}:${PORT}`)
  };
}

function countValidDraft(room, playerId) {
  if (!room.currentLetter || !room.answers[playerId]) return 0;
  let count = 0;
  for (const catId of room.settings.categories) {
    if (firstCharMatches(room.answers[playerId][catId] || '', room.currentLetter)) {
      count++;
    }
  }
  return count;
}

function isPlayerConnected(code, playerId) {
  const set = roomClients.get(code);
  if (!set) return false;
  for (const c of set) {
    if (c.playerId === playerId) return true;
  }
  return false;
}

function broadcast(room, eventName = 'state', extraPayload = null) {
  room.updatedAt = Date.now();
  const set = roomClients.get(room.code);
  if (!set) return;
  const payload = extraPayload || serializeRoom(room);
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of set) {
    try {
      client.res.write(data);
    } catch {
      // Ignore closed socket
    }
  }
}

function clearRoomTimers(room) {
  if (room.timerId) {
    clearTimeout(room.timerId);
    room.timerId = null;
  }
  if (room.drawTimeoutId) {
    clearTimeout(room.drawTimeoutId);
    room.drawTimeoutId = null;
  }
}

function startRoundDraw(room) {
  clearRoomTimers(room);
  const base = room.settings.includeHardLetters ? ALL_LETTERS : EASY_LETTERS;
  let pool = base.filter(l => !room.usedLetters.includes(l));
  if (pool.length === 0) {
    room.usedLetters = [];
    pool = [...base];
  }
  const letter = pool[Math.floor(Math.random() * pool.length)];
  room.drawPool = [...pool]; // letras que podiam cair (para a roleta no cliente)
  room.currentLetter = letter;
  room.usedLetters.push(letter);
  room.phase = 'drawing';
  room.stoppedBy = null;
  room.stoppedByPlayer = null;
  room.roundEndsAt = null;
  room.answers = {};
  room.validity = {};
  room.rejectedBy = {};
  room.roundScores = {};
  room.messages = []; // Apaga o chat ao iniciar a partida
  for (const p of room.players) {
    room.answers[p.id] = {};
    room.validity[p.id] = {};
  }

  broadcast(room, 'state');

  // Após a roleta (~5s de giro + revelação), começa a rodada
  room.drawTimeoutId = setTimeout(() => {
    room.phase = 'playing';
    if (room.settings.timeLimit > 0) {
      room.roundEndsAt = Date.now() + room.settings.timeLimit * 1000;
      room.timerId = setTimeout(() => {
        if (room.phase === 'playing') {
          finishRound(room, 'Tempo esgotado');
        }
      }, room.settings.timeLimit * 1000 + 200);
    } else {
      room.roundEndsAt = null;
    }
    broadcast(room, 'state');
  }, 6200);
}

function finishRound(room, stoppedByLabel, stoppedByPlayer = null) {
  if (room.phase !== 'playing') return;
  clearRoomTimers(room);
  room.phase = 'review';
  room.stoppedBy = stoppedByLabel;
  room.stoppedByPlayer = stoppedByPlayer;
  room.roundEndsAt = null;
  room.reviewCatIndex = 0;
  room.reviewSubPhase = 'category';
  room.reviewOkIds = [];
  room.lastEventToast = null;

  // Auto-evaluate initial validity for every player
  for (const p of room.players) {
    if (!room.answers[p.id]) room.answers[p.id] = {};
    if (!room.validity[p.id]) room.validity[p.id] = {};
    for (const catId of room.settings.categories) {
      const val = capitalizeWord(String(room.answers[p.id][catId] || '').trim());
      room.answers[p.id][catId] = val;
      room.validity[p.id][catId] =
        firstCharMatches(val, room.currentLetter) && normalize(val).length >= 2;
    }
  }

  broadcast(room, 'state');
}

function commitReviewAndNext(room) {
  if (room.phase !== 'review') return;
  const { scores } = computeReviewScores(room);
  for (const p of room.players) {
    p.score += scores[p.id] || 0;
  }
  room.history.push({
    round: room.round,
    letter: room.currentLetter,
    stoppedBy: room.stoppedBy,
    scores: { ...scores }
  });
  const ranking = [...room.players]
    .sort((a, b) => b.score - a.score)
    .map(p => ({ name: p.name, avatar: p.avatar, score: p.score, roundPts: scores[p.id] || 0 }));
  const isFinished = room.settings.totalRounds > 0 && room.round >= room.settings.totalRounds;
  const topScore = ranking[0] ? ranking[0].score : 0;
  const winners = ranking.filter(p => p.score === topScore).map(p => `${p.avatar} ${p.name}`);
  recordLog({
    type: isFinished ? 'match_finished' : 'round_finished',
    roomCode: room.code,
    round: room.round,
    totalRounds: room.settings.totalRounds,
    letter: room.currentLetter,
    stoppedBy: room.stoppedBy,
    winners,
    players: ranking
  });
  if (isFinished) {
    room.phase = 'finished';
    broadcast(room, 'state');
    return;
  }
  room.round += 1;
  startRoundDraw(room);
}

function commitReviewToLobby(room) {
  if (room.phase !== 'review') return;
  const { scores } = computeReviewScores(room);
  for (const p of room.players) {
    p.score += scores[p.id] || 0;
  }
  room.history.push({
    round: room.round,
    letter: room.currentLetter,
    stoppedBy: room.stoppedBy,
    scores: { ...scores }
  });
  room.round += 1;
  room.phase = 'lobby';
  broadcast(room, 'state');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 200_000) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
  const abs = path.join(PUBLIC_DIR, filePath);
  if (!abs.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(abs, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(abs).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.mp3': 'audio/mpeg',
      '.json': 'application/json'
    };
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // Info & active rooms list for easy 1-tap joining on phones
    if (req.method === 'GET' && pathname === '/api/info') {
      const ips = getLocalIPv4s();
      const primaryIp = ips[0] ? ips[0].address : 'localhost';
      const activeRooms = Array.from(rooms.values())
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(r => ({
          code: r.code,
          playerCount: r.players.length,
          phase: r.phase,
          hostName: (r.players.find(p => p.id === r.hostId) || {}).name || '—'
        }));
      return sendJson(res, 200, {
        port: PORT,
        lanUrl: `http://${primaryIp}:${PORT}`,
        allUrls: ips.map(i => `http://${i.address}:${PORT}`),
        categories: CATEGORIES,
        activeRooms
      });
    }

    // SSE stream
    if (req.method === 'GET' && pathname === '/api/events') {
      const code = sanitizeRoomCode(url.searchParams.get('room'));
      const playerId = String(url.searchParams.get('playerId') || '');
      const room = rooms.get(code);
      if (!room) {
        res.writeHead(404);
        return res.end('Room not found');
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');

      const client = { res, playerId };
      const set = roomClients.get(code);
      set.add(client);

      // Send initial state and notify others player connected
      res.write(`event: state\ndata: ${JSON.stringify(serializeRoom(room))}\n\n`);
      broadcast(room, 'state');

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(keepAlive);
        set.delete(client);
        broadcast(room, 'state');
      });
      return;
    }

    // Create room
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().slice(0, 20) || 'Jogador';
      const avatar = String(body.avatar || '😄').slice(0, 4);
      let code = sanitizeRoomCode(body.code);
      if (!code) code = generateRoomCode();
      if (rooms.has(code)) {
        // If room exists, join it instead? Let user know
        return sendJson(res, 409, { error: `A sala ${code} já existe. Clique em Entrar!` });
      }
      const player = {
        id: crypto.randomUUID(),
        name,
        avatar,
        color: PLAYER_COLORS[0],
        score: 0
      };
      const room = createRoom(code, player);
      recordLog({
        type: 'room_created',
        roomCode: room.code,
        host: `${player.avatar} ${player.name}`,
        players: [{ name: player.name, avatar: player.avatar, score: 0 }]
      });
      return sendJson(res, 201, { playerId: player.id, room: serializeRoom(room) });
    }

    // Join room
    if (req.method === 'POST' && pathname === '/api/rooms/join') {
      const body = await readBody(req);
      const code = sanitizeRoomCode(body.code);
      const name = String(body.name || '').trim().slice(0, 20) || 'Jogador';
      const avatar = String(body.avatar || '🙂').slice(0, 4);
      const existingId = String(body.playerId || '');
      const room = rooms.get(code);
      if (!room) {
        return sendJson(res, 404, { error: `Sala ${code || '?'} não encontrada.` });
      }

      let player = room.players.find(p => p.id === existingId);
      if (!player) {
        player = {
          id: crypto.randomUUID(),
          name,
          avatar,
          color: pickPlayerColor(room),
          score: 0
        };
        room.players.push(player);
        room.answers[player.id] = {};
        room.validity[player.id] = {};
      } else {
        player.name = name;
        player.avatar = avatar;
      }

      broadcast(room, 'state');
      return sendJson(res, 200, { playerId: player.id, room: serializeRoom(room) });
    }

    // Live typing preview in chat
    if (req.method === 'POST' && pathname === '/api/rooms/chat-typing') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      const player = room.players.find(p => p.id === body.playerId);
      if (!player) return sendJson(res, 403, { error: 'Jogador inválido' });
      const text = String(body.text || '').slice(0, 300);
      broadcast(room, 'chat-typing', {
        playerId: player.id,
        name: player.name,
        avatar: player.avatar,
        color: player.color,
        text
      });
      return sendJson(res, 200, { ok: true });
    }

    // Chat message in room
    if (req.method === 'POST' && pathname === '/api/rooms/chat') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      const player = room.players.find(p => p.id === body.playerId);
      if (!player) return sendJson(res, 403, { error: 'Jogador inválido' });
      const text = String(body.text || '').trim().slice(0, 300);
      if (!text) return sendJson(res, 400, { error: 'Mensagem vazia' });

      if (!room.messages) room.messages = [];
      const msg = {
        id: crypto.randomUUID(),
        playerId: player.id,
        name: player.name,
        avatar: player.avatar,
        color: player.color,
        text,
        ts: Date.now()
      };
      room.messages.push(msg);
      if (room.messages.length > 100) room.messages.shift();
      broadcast(room, 'chat-typing', {
        playerId: player.id,
        name: player.name,
        avatar: player.avatar,
        color: player.color,
        text: ''
      });
      broadcast(room, 'chat', msg);
      return sendJson(res, 201, { ok: true, msg });
    }

    // Update player profile (name / avatar) from lobby
    if (req.method === 'POST' && pathname === '/api/rooms/profile') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      const player = room.players.find(p => p.id === body.playerId);
      if (!player) return sendJson(res, 403, { error: 'Jogador inválido' });
      if (typeof body.name === 'string') {
        const clean = body.name.trim().slice(0, 20);
        if (clean) player.name = clean;
      }
      if (typeof body.avatar === 'string' && body.avatar.trim()) {
        player.avatar = body.avatar.trim().slice(0, 4);
      }
      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Update settings
    if (req.method === 'POST' && pathname === '/api/rooms/settings') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      if (room.phase !== 'lobby') return sendJson(res, 400, { error: 'Só é possível editar no lobby' });

      if (typeof body.addCustomCategory === 'string') {
        const label = body.addCustomCategory.trim().slice(0, 30);
        if (label) {
          const allCats = getAllCategories(room);
          const slug = 'c_' + normalize(label).replace(/[^a-z0-9]+/g, '_') + '_' + Math.floor(Math.random() * 1000);
          if (!allCats.some(c => normalize(c.label) === normalize(label))) {
            const newCat = { id: slug, label, custom: true };
            room.settings.customCategories.push(newCat);
            room.settings.categories.push(slug);
            if (!persistedCustomCategories.some(c => normalize(c.label) === normalize(label))) {
              persistedCustomCategories.push(newCat);
              savePersistedCustomCategories();
            }
          }
        }
      }
      if (Array.isArray(body.categories)) {
        const validIds = new Set(getAllCategories(room).map(c => c.id));
        const filtered = body.categories.filter(id => validIds.has(id));
        if (filtered.length >= 5) room.settings.categories = filtered;
      }
      if (typeof body.timeLimit === 'number' && [0, 60, 120, 180, 240, 300].includes(body.timeLimit)) {
        room.settings.timeLimit = body.timeLimit;
      }
      if (typeof body.totalRounds === 'number' && [0, 2, 4, 6, 8, 10].includes(body.totalRounds)) {
        room.settings.totalRounds = body.totalRounds;
      }
      if (typeof body.includeHardLetters === 'boolean') {
        room.settings.includeHardLetters = body.includeHardLetters;
      }

      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Start round
    if (req.method === 'POST' && pathname === '/api/rooms/start') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      if (room.settings.categories.length < 5) {
        return sendJson(res, 400, { error: 'Selecione pelo menos 5 categorias para começar.' });
      }
      startRoundDraw(room);
      return sendJson(res, 200, { ok: true });
    }

    // Sync draft answers while playing
    if (req.method === 'POST' && pathname === '/api/rooms/draft') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      const playerId = String(body.playerId || '');
      if (!room.players.some(p => p.id === playerId)) return sendJson(res, 403, { error: 'Jogador inválido' });
      if (room.phase !== 'playing') return sendJson(res, 200, { ok: true });

      if (!room.answers[playerId]) room.answers[playerId] = {};
      const incoming = body.answers || {};
      for (const catId of room.settings.categories) {
        if (typeof incoming[catId] === 'string') {
          room.answers[playerId][catId] = incoming[catId].slice(0, 60);
        }
      }
      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Call STOP! (só permite se TODOS os campos estiverem preenchidos com pelo menos 2 letras)
    if (req.method === 'POST' && pathname === '/api/rooms/stop') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      const player = room.players.find(p => p.id === body.playerId);
      if (!player) return sendJson(res, 403, { error: 'Jogador inválido' });
      if (room.phase !== 'playing') return sendJson(res, 200, { ok: true });

      const incoming = body.answers || {};
      const missing = [];
      for (const catId of room.settings.categories) {
        const val = String(incoming[catId] || '').trim();
        if (normalize(val).length < 2) {
          missing.push(catId);
        }
      }
      if (missing.length > 0) {
        return sendJson(res, 400, {
          error: `Preencha todos os campos com pelo menos 2 letras para dar STOP! (faltam ${missing.length})`
        });
      }

      if (!room.answers[player.id]) room.answers[player.id] = {};
      for (const catId of room.settings.categories) {
        room.answers[player.id][catId] = String(incoming[catId] || '').trim().slice(0, 60);
      }

      finishRound(room, `${player.avatar} ${player.name}`, {
        id: player.id,
        name: player.name,
        avatar: player.avatar,
        color: player.color
      });
      return sendJson(res, 200, { ok: true });
    }

    // Toggle validity of an answer in review
    if (req.method === 'POST' && pathname === '/api/rooms/toggle-valid') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      if (room.phase !== 'review') return sendJson(res, 400, { error: 'Fora da conferência' });

      const actor = room.players.find(p => p.id === body.playerId);
      const catId = String(body.catId || '');
      const ids = Array.isArray(body.targetPlayerIds) && body.targetPlayerIds.length > 0
        ? body.targetPlayerIds.map(String)
        : [String(body.targetPlayerId || '')];

      const refId = ids[0];
      const refRaw = (room.answers[refId] && room.answers[refId][catId]) || '';
      if (!refRaw.trim()) return sendJson(res, 200, { ok: true });

      if (!room.rejectedBy) room.rejectedBy = {};
      if (!room.rejectedBy[catId]) room.rejectedBy[catId] = {};

      let newlyInvalidated = false;
      for (const tid of ids) {
        if (!room.validity[tid]) room.validity[tid] = {};
        if (((room.answers[tid] && room.answers[tid][catId]) || '').trim()) {
          if (room.validity[tid][catId] !== false) newlyInvalidated = true;
          room.validity[tid][catId] = false; // definitivo: não tem como desfazer!
          if (!room.rejectedBy[catId][tid]) room.rejectedBy[catId][tid] = [];
          if (actor && !room.rejectedBy[catId][tid].some(r => r.id === actor.id)) {
            room.rejectedBy[catId][tid].push({
              id: actor.id,
              name: actor.name,
              avatar: actor.avatar,
              color: actor.color
            });
          }
        }
      }
      if (newlyInvalidated) {
        room.reviewOkIds = [];
      }
      const actorName = actor ? actor.name : 'Alguém';
      room.lastEventToast = {
        id: Date.now() + '-' + Math.random(),
        text: `${actorName} marcou "Não vale" em "${refRaw}"`
      };
      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Player confirms OK on current review category (waits for ALL players)
    if (req.method === 'POST' && pathname === '/api/rooms/review-ok') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      if (room.phase !== 'review' || room.reviewSubPhase !== 'category') {
        return sendJson(res, 200, { ok: true });
      }
      const playerId = String(body.playerId || '');
      if (!room.players.some(p => p.id === playerId)) return sendJson(res, 403, { error: 'Jogador inválido' });

      if (!room.reviewOkIds.includes(playerId)) {
        room.reviewOkIds.push(playerId);
      }

      // Check consensus among connected players (fallback to all players if none show connected)
      const activePlayers = room.players.filter(p => isPlayerConnected(room.code, p.id));
      const required = activePlayers.length > 0 ? activePlayers : room.players;
      const allOk = required.every(p => room.reviewOkIds.includes(p.id));

      if (allOk) {
        if (room.reviewCatIndex < room.settings.categories.length - 1) {
          room.reviewCatIndex += 1;
          room.reviewOkIds = [];
          room.lastEventToast = null;
        } else {
          room.reviewSubPhase = 'summary';
          room.reviewOkIds = [];
          room.lastEventToast = null;
        }
      }

      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Commit review scores and start next round
    if (req.method === 'POST' && pathname === '/api/rooms/next') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      commitReviewAndNext(room);
      return sendJson(res, 200, { ok: true });
    }

    // Commit review scores and go back to lobby
    if (req.method === 'POST' && pathname === '/api/rooms/lobby') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      if (room.phase === 'review') {
        commitReviewToLobby(room);
      } else {
        clearRoomTimers(room);
        room.phase = 'lobby';
        broadcast(room, 'state');
      }
      return sendJson(res, 200, { ok: true });
    }

    // Reset scores
    if (req.method === 'POST' && pathname === '/api/rooms/reset') {
      const body = await readBody(req);
      const room = rooms.get(sanitizeRoomCode(body.code));
      if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
      clearRoomTimers(room);
      room.round = 1;
      room.usedLetters = [];
      room.history = [];
      room.phase = 'lobby';
      room.currentLetter = '';
      for (const p of room.players) p.score = 0;
      broadcast(room, 'state');
      return sendJson(res, 200, { ok: true });
    }

    // Shorten URL via free is.gd / tinyurl API (server-side to avoid CORS)
    if (req.method === 'GET' && pathname === '/api/shorten') {
      const targetUrl = String(url.searchParams.get('url') || '');
      if (!/^https?:\/\//.test(targetUrl)) {
        return sendJson(res, 400, { error: 'URL inválida' });
      }
      try {
        const https = require('https');
        const shorten = (apiUrl) => new Promise((resolve, reject) => {
          const r = https.get(apiUrl, { timeout: 6000 }, (resp) => {
            let body = '';
            resp.on('data', c => (body += c));
            resp.on('end', () => {
              const trimmed = body.trim();
              if (resp.statusCode === 200 && /^https?:\/\//.test(trimmed)) resolve(trimmed);
              else reject(new Error('shortener failed'));
            });
          });
          r.on('error', reject);
          r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
        });
        const shortUrl = await shorten(`https://is.gd/create.php?format=simple&url=${encodeURIComponent(targetUrl)}`)
          .catch(() => shorten(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(targetUrl)}`));
        return sendJson(res, 200, { shortUrl });
      } catch {
        return sendJson(res, 200, { shortUrl: targetUrl });
      }
    }

    // Secret standalone logs page (not linked anywhere in game UI)
    if (req.method === 'GET' && pathname === '/api/logs') {
      return sendJson(res, 200, { logs: gameLogs, activeRooms: rooms.size });
    }
    if (req.method === 'GET' && (pathname === '/logs' || pathname === '/logs/')) {
      const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Logs · Malu Stop</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; background: #0d1025; color: #f8fafc; padding: 20px; }
    .wrap { max-width: 820px; margin: 0 auto; }
    h1 { margin: 0 0 4px; font-size: 22px; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 16px; }
    .btn { padding: 8px 14px; border-radius: 10px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-weight: 700; cursor: pointer; font-size: 13px; }
    .btn.active { background: #7c5cff; border-color: #7c5cff; }
    .card { background: #161c36; border: 1px solid #2b3561; border-radius: 14px; padding: 14px 16px; margin-bottom: 10px; }
    .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
    .badge { font-size: 11px; font-weight: 800; padding: 3px 9px; border-radius: 999px; text-transform: uppercase; }
    .b-room { background: rgba(56, 198, 255, .18); color: #7dd3fc; }
    .b-round { background: rgba(139, 92, 246, .22); color: #c4b5fd; }
    .b-match { background: rgba(250, 204, 21, .2); color: #fde047; }
    .meta { color: #94a3b8; font-size: 12px; }
    .players { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .pill { background: #0f172a; border: 1px solid #334155; padding: 4px 10px; border-radius: 999px; font-size: 12px; }
    .empty { text-align: center; color: #64748b; padding: 40px 10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Logs de Partidas</h1>
    <div class="sub" id="summary">Carregando...</div>
    <div class="toolbar">
      <button class="btn active" id="btn-today">Hoje</button>
      <button class="btn" id="btn-all">Todos os dias</button>
      <button class="btn" id="btn-refresh">Atualizar</button>
    </div>
    <div id="list"></div>
  </div>
  <script>
    let mode = 'today';
    let allLogs = [];
    function isToday(ts) {
      const d = new Date(ts), n = new Date();
      return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    }
    function fmt(ts) {
      return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    }
    function render() {
      const list = mode === 'today' ? allLogs.filter(l => isToday(l.ts)) : allLogs;
      const roomsCount = new Set(list.filter(l => l.type === 'room_created').map(l => l.roomCode)).size;
      const matchesCount = list.filter(l => l.type === 'match_finished').length;
      document.getElementById('summary').textContent = list.length + ' evento(s) · ' + roomsCount + ' sala(s) criada(s) · ' + matchesCount + ' partida(s) finalizada(s)';
      const box = document.getElementById('list');
      if (!list.length) {
        box.innerHTML = '<div class="empty">Nenhuma partida registrada ainda neste período.</div>';
        return;
      }
      box.innerHTML = list.map(l => {
        const cls = l.type === 'match_finished' ? 'b-match' : l.type === 'round_finished' ? 'b-round' : 'b-room';
        const lbl = l.type === 'match_finished' ? 'Partida finalizada' : l.type === 'round_finished' ? ('Rodada ' + l.round + ' (' + (l.letter || '-') + ')') : 'Sala criada';
        const winners = l.winners && l.winners.length ? ' · 🏆 ' + l.winners.join(', ') : '';
        const host = l.host ? ' · Criada por ' + l.host : '';
        const players = (l.players || []).map(p => '<span class="pill">' + (p.avatar || '') + ' ' + (p.name || '') + ' — <b>' + (p.score ?? 0) + ' pts</b></span>').join('');
        return '<div class="card"><div class="row"><div><span class="badge ' + cls + '">' + lbl + '</span> <b>Sala ' + (l.roomCode || '-') + '</b>' + host + winners + '</div><span class="meta">' + fmt(l.ts) + '</span></div>' + (players ? '<div class="players">' + players + '</div>' : '') + '</div>';
      }).join('');
    }
    async function load() {
      const r = await fetch('/api/logs');
      const d = await r.json();
      allLogs = d.logs || [];
      render();
    }
    document.getElementById('btn-today').onclick = () => { mode = 'today'; document.getElementById('btn-today').classList.add('active'); document.getElementById('btn-all').classList.remove('active'); render(); };
    document.getElementById('btn-all').onclick = () => { mode = 'all'; document.getElementById('btn-all').classList.add('active'); document.getElementById('btn-today').classList.remove('active'); render(); };
    document.getElementById('btn-refresh').onclick = load;
    load();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    // Short URL routes: /malustop/:code and direct /:code (e.g. /3423)
    if (req.method === 'GET' && /^\/malustop\/[A-Za-z0-9]{1,6}\/?$/.test(pathname)) {
      return serveStatic(req, res, '/index.html');
    }
    if (
      req.method === 'GET' &&
      /^\/[A-Za-z0-9]{1,6}\/?$/.test(pathname) &&
      !pathname.startsWith('/api') &&
      pathname !== '/favicon.ico' &&
      pathname !== '/logs'
    ) {
      return serveStatic(req, res, '/index.html');
    }

    // Fallback to static files
    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('Server error:', err);
    return sendJson(res, 500, { error: err.message || 'Erro interno' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIPv4s();
  console.log('\n========================================');
  console.log('  🎉 MALU STOP - Servidor Online!');
  console.log('========================================');
  console.log(`  Neste PC:   http://localhost:${PORT}`);
  for (const ip of ips) {
    console.log(`  No celular: http://${ip.address}:${PORT}  (${ip.name})`);
  }
  console.log('========================================\n');
});
