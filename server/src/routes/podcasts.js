// Подкасти: пошук, підписки, випуски, збереження й де людина зупинилася (див. ../podcasts.js).
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { pipeline } from 'node:stream/promises';
import { q } from '../db.js';
import { requireAuth } from '../auth.js';
import { config, UPLOAD_DIR } from '../config.js';
import { now, int, str, fail, page } from '../util.js';
import { emit } from '../realtime.js';
import { checkSignature } from '../library.js';
import {
  searchPodcasts, openPodcast, refreshPodcast, refreshSubs, podcast, episode, serPodcast, episodes, setProgress, saveEpisode, unsaveEpisode, openAudio,
} from '../podcasts.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);
r.use((req, res, next) => {
  if (!config.podcasts) fail(404, tr('Подкасти вимкнено на цьому сервері'));
  next();
});

const NEWEST = 'e.published_at DESC, e.id DESC';

/** Мої подкасти, почате й найновіші випуски з підписок. */
r.get('/', (req, res) => {
  const uid = req.user.id;
  refreshSubs(uid).catch((e) => console.error(e));
  res.json({
    items: q.all(`SELECT p.*, (SELECT MAX(published_at) FROM podcast_episodes e WHERE e.podcast_id = p.id) AS latest
      FROM podcast_subs s JOIN podcasts p ON p.id = s.podcast_id WHERE s.user_id = ? ORDER BY latest DESC, p.id DESC`, uid).map((p) => ({ ...serPodcast(p, uid), latest: p.latest })),
    started: episodes(uid, 'g.done = 0 AND g.position > 15', 'g.updated_at DESC', [], { limit: 5 }),
    latest: episodes(uid, 'e.podcast_id IN (SELECT podcast_id FROM podcast_subs WHERE user_id = ?)', NEWEST, [uid], { limit: 30 }),
  });
});

r.get('/search', async (req, res) => {
  const term = str(req.query.q, 100);
  res.json({ items: term ? await searchPodcasts(req.user.id, term) : [] });
});

/** Збережені на цьому пристрої випуски людини. */
r.get('/saved', (req, res) => {
  const uid = req.user.id;
  const { count, size } = q.get('SELECT COUNT(*) AS count, TOTAL(e.size) AS size FROM podcast_saves s JOIN podcast_episodes e ON e.id = s.episode_id WHERE s.user_id = ?', uid);
  res.json({ count, size, items: episodes(uid, 's.user_id IS NOT NULL', 's.created_at DESC, e.id DESC', [], page(req, 100, 500)) });
});

/** Відкрити подкаст за адресою стрічки (з пошуку чи вставленою людиною). */
r.post('/', async (req, res) => {
  const id = await openPodcast(str((req.body || {}).feed, 4000));
  res.json(serPodcast(podcast(id), req.user.id));
});

r.get('/:id', async (req, res) => {
  const p = podcast(int(req.params.id));
  const { offset, limit } = page(req, 50, 200);
  if (!offset) {
    // сайт подкасту не відповідає чи думає задовго — показуємо, що вже є (причина — в error), а нове дійде подією
    let late = false;
    const fresh = refreshPodcast(p, req.query.refresh === '1' && now() - p.checked_at > 10)
      .then((news) => news && late && emit(req.user.id, 'podcasts_updated')).catch(() => {});
    await Promise.race([fresh, new Promise((ok) => setTimeout(ok, 6000).unref())]);
    late = true;
  }
  const text = str(req.query.q, 100).toLowerCase();
  const where = `e.podcast_id = ?${text ? " AND instr(ulower(e.title || ' ' || e.about), ?) > 0" : ''}`;
  const args = text ? [p.id, text] : [p.id];
  res.json({
    podcast: serPodcast(podcast(p.id), req.user.id),
    count: q.val(`SELECT COUNT(*) FROM podcast_episodes e WHERE ${where}`, ...args),
    items: episodes(req.user.id, where, req.query.order === 'old' ? 'e.published_at, e.id' : NEWEST, args, { offset, limit }),
  });
});

r.put('/:id/sub', (req, res) => {
  const p = podcast(int(req.params.id));
  q.run('INSERT OR IGNORE INTO podcast_subs(user_id, podcast_id, created_at) VALUES (?, ?, ?)', req.user.id, p.id, now());
  res.json(serPodcast(p, req.user.id));
});
r.delete('/:id/sub', (req, res) => {
  const p = podcast(int(req.params.id));
  q.run('DELETE FROM podcast_subs WHERE user_id = ? AND podcast_id = ?', req.user.id, p.id);
  res.json(serPodcast(p, req.user.id));
});

r.put('/episodes/:id/saved', (req, res) => res.json(saveEpisode(req.user.id, int(req.params.id))));
r.delete('/episodes/:id/saved', (req, res) => {
  unsaveEpisode(req.user.id, int(req.params.id));
  res.json({ save: '' });
});
r.put('/episodes/:id/progress', (req, res) => res.json(setProgress(req.user.id, int(req.params.id), req.body || {})));

export default r;

/** Звук випуску за підписаним посиланням: збережений — з диска, решта — із сайту подкасту через цей сервер. */
export async function episodeAudio(req, res) {
  if (!config.podcasts) return res.sendStatus(404);
  const id = String(req.params.id);
  if (!checkSignature('podcast', 0, id, req.query.e, req.query.s)) return res.status(403).type('text/plain; charset=utf-8').send(tr('Посилання застаріло — оновіть сторінку'));
  const ctl = new AbortController();
  try {
    const e = episode(int(id));
    res.set('Cache-Control', 'private, no-store');
    if (e.file && fs.existsSync(path.join(UPLOAD_DIR, e.file))) return res.sendFile(e.file, { root: UPLOAD_DIR, cacheControl: false });
    res.on('close', () => ctl.abort());
    const up = await openAudio(e, req.get('range'), ctl.signal);
    res.status(up.res.statusCode).type(up.type);
    for (const h of ['content-length', 'content-range', 'accept-ranges']) if (up.res.headers[h]) res.set(h, up.res.headers[h]);
    if (req.method === 'HEAD') {
      up.res.destroy();
      return res.end();
    }
    await pipeline(up.res, res);
  } catch (e) {
    if (ctl.signal.aborted || res.headersSent) return res.destroy();
    res.status(e.status || 502).type('text/plain; charset=utf-8').send(e.status ? e.message : tr('Сайт подкасту зараз не відповідає'));
  }
}
