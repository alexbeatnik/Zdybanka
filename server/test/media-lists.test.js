import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

test('Кількість SQL-запитів не залежить від довжини списку медіа', async (t) => {
  const server = await startServer({ P2P: '0' });
  t.after(() => server.close());
  const { q, tx } = await import('../src/db.js');
  const viewer = await server.register('olena');
  const local = viewer.user.id;
  const remote = (await server.register('taras')).user.id;
  tx(() => {
    q.run('UPDATE users SET is_remote = 1 WHERE id = ?', remote);
    // відео й музику людини з іншого пристрою бачать її друзі
    q.run('INSERT INTO friends(user_id, friend_id, created_at) VALUES (?, ?, 0), (?, ?, 0)', local, remote, remote, local);
    for (let i = 1; i <= 50; i++) {
      const owner = i % 2 ? local : remote;
      const file = 'p2p/' + i;
      const status = owner === remote ? 'fetch' : 'ready';
      if (status === 'fetch') q.run('INSERT INTO p2p_need(hash, file, held) VALUES (?, ?, ?)', String(i), file, i % 4 ? 1 : 0);
      const aid = q.run('INSERT INTO audios(owner_id, title, file, status, created_at) VALUES (?, ?, ?, ?, ?)', owner, 'Трек ' + i, file, status, i).id;
      q.run('INSERT INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', local, aid, i);
      const vid = q.run('INSERT INTO videos(owner_id, title, file, status, created_at) VALUES (?, ?, ?, ?, ?)', owner, 'Відео ' + i, file, status, i).id;
      q.run('INSERT INTO video_episodes(video_id, series, season, episode) VALUES (?, ?, 1, 1)', vid, 'Серіал ' + i);
    }
  });

  const result = (await viewer.get('/audio', { q: 'тРеК 1', offset: 10, limit: 5 })).body;
  assert.equal(result.count, 50);
  assert.equal(result.matched, 11);
  assert.deepEqual(result.items.map((a) => a.title), ['Трек 1']);

  const reads = ['get', 'all', 'val'].map((key) => t.mock.method(q, key));
  for (const path of ['/audio', '/audio/search', '/videos', '/videos/series']) {
    const load = async (limit) => {
      for (const fn of reads) fn.mock.resetCalls();
      const result = await viewer.get(path, { limit });
      assert.equal(result.status, 200);
      assert.equal(result.body.items.length, limit);
      if (path !== '/videos/series') {
        const [first, second, third] = result.body.items;
        assert.equal(first.remote, true);
        assert.equal(first.held, true);
        assert.equal(second.remote, false);
        assert.equal(third.remote, true);
        assert.equal(third.held, false);
      }
      return reads.reduce((n, fn) => n + fn.mock.callCount(), 0);
    };
    const small = await load(3);
    const large = await load(50);
    t.diagnostic(`${path} · 3 → 50 записів · ${small} → ${large} читань`);
    assert.equal(large, small, path);
  }
});
