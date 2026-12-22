import { Router } from 'express';
import { q, getSetting } from '../db.js';
import { config } from '../config.js';
import { hashPassword, verifyPassword, createToken, revokeToken, requireAuth, loginThrottle } from '../auth.js';
import { selfUser, counters } from '../models.js';
import { now, str, fail, int, isLocalRequest } from '../util.js';
import { compressionEnabled } from '../media.js';
import { p2pIdOf } from '../p2p/store.js';
import { tr } from '../i18n.js';

const r = Router();

export function registrationOpen() {
  return getSetting('registration', config.registration) === 'open';
}

/** Публічна інформація про сервер — мобільний застосунок перевіряє нею адресу. */
r.get('/server-info', (req, res) => {
  const users = q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0 AND is_remote = 0');
  res.json({
    app: 'zdybanka',
    name: getSetting('site_name', config.siteName),
    version: config.version,
    // перший акаунт на пристрої із закритою реєстрацією (застосунок) створюється лише на ньому самому
    registration_open: registrationOpen() || (users === 0 && isLocalRequest(req)),
    has_users: users > 0,
    limits: { file_mb: config.maxFileMB, photo_mb: config.maxPhotoMB, video_mb: config.maxVideoMB, audio_mb: config.maxAudioMB },
    compression: { video: compressionEnabled('video'), audio: compressionEnabled('audio'), video_res: config.videoRes },
    // пункт «Новини» видно одразу після запуску, ще до першого імпорту (він стартує за 15 с і триває хвилину)
    podcasts: config.podcasts,
    news: config.telegram && q.val('SELECT COUNT(*) FROM tg_channels WHERE community_id IS NOT NULL OR enabled = 1') > 0,
    // обмін з друзями поруч (сторінка «Поруч»)
    p2p: config.p2p,
    // кнопка «Очистити профіль» у налаштуваннях власника: лише коли сервер запускає застосунок
    can_reset: config.hostRestart && isLocalRequest(req),
  });
});

r.post('/auth/register', async (req, res) => {
  const b = req.body || {};
  const usersCount = q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0 AND is_remote = 0');
  if (!registrationOpen()) {
    if (usersCount > 0) fail(403, tr('Реєстрацію закрито адміністратором'));
    // порожній пристрій (щойно встановлений чи очищений): перший акаунт стає власником і адміністратором —
    // його створює лише той, хто тримає пристрій у руках, а не будь-хто в тій самій мережі
    if (!isLocalRequest(req)) fail(403, tr('Реєстрацію закрито: перший акаунт створюється на самому пристрої'));
  }

  const login = str(b.login, 64);
  const password = String(b.password || '');
  const first = str(b.first_name, 50);
  const last = str(b.last_name, 50);
  if (!/^[\p{L}\p{N}_.\-@]{3,64}$/u.test(login)) fail(400, tr('Логін: від 3 символів, лише літери, цифри та _ . - @'));
  if (password.length < 6) fail(400, tr('Пароль має містити щонайменше 6 символів'));
  if (!first) fail(400, tr("Вкажіть ім'я"));
  if (q.get('SELECT 1 FROM users WHERE login = ?', login)) fail(409, tr('Такий логін уже зайнятий'));

  const t = now();
  const { id } = q.run(
    'INSERT INTO users(login, password_hash, first_name, last_name, sex, birthday, is_admin, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    login, hashPassword(password), first, last, [0, 1, 2].includes(int(b.sex)) ? int(b.sex) : 0, str(b.birthday, 10),
    usersCount === 0 ? 1 : 0, t, t,
  );
  // ключі для обміну з друзями поруч — одразу, щоб людину було видно сусідам
  await p2pIdOf(id);
  const user = q.get('SELECT * FROM users WHERE id = ?', id);
  const token = createToken(id, req.get('user-agent') || '');
  res.status(201).json({ token, user: selfUser(user) });
});

r.post('/auth/login', (req, res) => {
  const b = req.body || {};
  const th = loginThrottle(req.ip);
  if (th.blocked) fail(429, tr('Забагато спроб. Спробуйте за 10 хвилин'));
  const user = q.get('SELECT * FROM users WHERE login = ?', str(b.login, 64));
  if (!user || user.is_bot || user.is_remote || !verifyPassword(String(b.password || ''), user.password_hash)) {
    th.fail();
    fail(401, tr('Неправильний логін або пароль'));
  }
  th.ok();
  const token = createToken(user.id, req.get('user-agent') || '');
  res.json({ token, user: selfUser(user) });
});

r.post('/auth/logout', requireAuth, (req, res) => {
  revokeToken(req.token);
  res.json({ ok: true });
});

r.get('/me', requireAuth, (req, res) => {
  res.json({ user: selfUser(req.user), counters: counters(req.user.id) });
});

r.get('/counters', requireAuth, (req, res) => {
  res.json(counters(req.user.id));
});

export default r;
