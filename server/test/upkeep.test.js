// Те, що сервер робить непомітно: прибирає недороблені копії після раптової зупинки й застосовує довгі черги записів.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';

let srv;
let q;
let tx;
before(async () => {
  srv = await startServer({ P2P: '0' });
  ({ q, tx } = await import('../src/db.js'));
});
after(() => srv.close());

test('після невдалого BEGIN наступна транзакція й далі відкочується цілком', () => {
  q.run('BEGIN');
  try {
    assert.throws(() => tx(() => {}), /transaction/i);
  } finally {
    q.run('ROLLBACK');
  }
  assert.throws(() => tx(() => {
    tx(() => q.run("INSERT INTO settings(key, value) VALUES ('rollback_test', '1')"));
    throw new Error('stop');
  }), /stop/);
  assert.equal(q.get("SELECT value FROM settings WHERE key = 'rollback_test'"), undefined);
});

test('недороблені копії: старі зникають, свіжі й файли, які ще докачуються, лишаються', async () => {
  const { sweepParts } = await import('../src/media.js');
  const put = (rel, days) => {
    const full = path.join(srv.dataDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
    const t = Date.now() / 1000 - days * 86400;
    fs.utimesSync(full, t, t);
    return full;
  };
  const old = [put('uploads/videos/aa.mp4.part', 2), put('uploads/p2p/bb.tmp', 2), put('library-cache/cc.mp4.1.dd.part', 2)];
  const kept = [put('uploads/videos/new.mp4.part', 0), put('uploads/videos/ready.mp4', 30), put('uploads/p2p/friend.mp4.part', 30)];
  q.run("INSERT INTO p2p_need(hash, file) VALUES ('h', 'p2p/friend.mp4')");
  await sweepParts();
  q.run("DELETE FROM p2p_need WHERE hash = 'h'");
  assert.deepEqual(old.map((f) => fs.existsSync(f)), [false, false, false]);
  assert.deepEqual(kept.map((f) => fs.existsSync(f)), [true, true, true]);
});

test('журнал із тисячами записів, що чекають, не затримує записів інших друзів', async () => {
  const { applyPending } = await import('../src/p2p/apply.js');
  const key = (ch) => ch.repeat(43);
  const [busy, friend, awaited] = [key('A'), key('B'), key('C')];
  const people = {};
  for (const [name, id] of [['busy', key('D')], ['friend', key('E')], ['awaited', key('F')]]) {
    people[name] = q.run("INSERT INTO users(login, password_hash, first_name, is_remote, p2p_id, created_at) VALUES (?, '', ?, 1, ?, 0)", name, name, id).id;
    q.run("INSERT INTO p2p_journals(dev, id, cert) VALUES (?, ?, '')", { busy, friend, awaited }[name], id);
  }
  const entry = (dev, seq, kind, d) => q.run('INSERT INTO p2p_entries(dev, seq, kind, t, body) VALUES (?, ?, ?, ?, ?)',
    dev, seq, kind, 1000, JSON.stringify({ t: 1000, d }));
  tx(() => {
    // поширення дописів, яких ще не привезли
    for (let i = 1; i <= 5200; i++) entry(busy, i, 'post', { text: '', repost: `${awaited}:${i}` });
    entry(friend, 1, 'post', { text: 'Я тут' });
  });
  assert.equal(applyPending(), 1);
  assert.equal(q.val('SELECT text FROM posts WHERE author_id = ?', people.friend), 'Я тут');
  assert.equal(q.val('SELECT COUNT(*) FROM p2p_entries WHERE state = 0'), 5200);
  // привезли один із них — застосовується і його поширення
  entry(awaited, 5100, 'post', { text: 'Нарешті' });
  assert.equal(applyPending(), 2);
  assert.equal(q.val('SELECT COUNT(*) FROM posts WHERE author_id = ? AND repost_id IS NOT NULL', people.busy), 1);
});
