import { WebSocketServer } from 'ws';
import { sha256, userByToken } from './auth.js';
import { q } from './db.js';
import { now } from './util.js';
import { counters } from './models.js';

/** userId -> Set<WebSocket> */
const clients = new Map();

// Сеанс може завершити й окремий процес device-cli, поки з’єднання відкрите.
function sessionActive(ws) {
  if (ws.readyState !== ws.OPEN) return false;
  if (q.get('SELECT 1 FROM tokens WHERE token_hash = ?', ws.tokenHash)) return true;
  ws.close(4001, 'unauthorized');
  return false;
}

export function closeRevokedSessions(userId) {
  for (const ws of clients.get(userId) || []) sessionActive(ws);
}

export function isConnected(userId) {
  const set = clients.get(userId);
  return !!set && set.size > 0;
}

export function emit(userId, type, data = {}) {
  const set = clients.get(userId);
  if (!set) return;
  const msg = JSON.stringify({ type, data });
  for (const ws of set) {
    if (sessionActive(ws)) ws.send(msg);
  }
}

export function pushCounters(userId) {
  if (isConnected(userId)) emit(userId, 'counters', counters(userId));
}

export function attachRealtime(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    ws.on('error', () => ws.terminate());
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const user = userByToken(token);
    if (!user) {
      ws.close(4001, 'unauthorized');
      return;
    }
    const uid = user.id;
    ws.tokenHash = sha256(token);
    ws.isAlive = true;
    if (!clients.has(uid)) clients.set(uid, new Set());
    clients.get(uid).add(ws);
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', now(), uid);

    ws.send(JSON.stringify({ type: 'hello', data: { user_id: uid, counters: counters(uid) } }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      if (!sessionActive(ws)) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'typing' && Number.isInteger(msg.to)) {
        emit(msg.to, 'typing', { from_id: uid });
      } else if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', data: {} }));
      }
    });

    ws.on('close', () => {
      const set = clients.get(uid);
      if (set) {
        set.delete(ws);
        if (!set.size) clients.delete(uid);
      }
      q.run('UPDATE users SET last_seen = ? WHERE id = ?', now(), uid);
    });
  });

  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      if (sessionActive(ws)) ws.ping();
    }
  }, 30000);
  timer.unref();
  wss.on('close', () => clearInterval(timer));
  return wss;
}
