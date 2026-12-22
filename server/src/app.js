import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { config, UPLOAD_DIR } from './config.js';
import { authOptional } from './auth.js';
import { HttpError } from './util.js';
import { knownMediaFile } from './upload.js';
import authRoutes from './routes/auth.js';
import usersRoutes from './routes/users.js';
import friendsRoutes from './routes/friends.js';
import wallRoutes from './routes/wall.js';
import photosRoutes from './routes/photos.js';
import videosRoutes from './routes/videos.js';
import listeningRoutes from './routes/listening.js';
import audioRoutes from './routes/audio.js';
import podcastRoutes, { episodeAudio } from './routes/podcasts.js';
import familyRoutes from './routes/families.js';
import groupRoutes from './routes/groups.js';
import messagesRoutes from './routes/messages.js';
import notificationsRoutes from './routes/notifications.js';
import deviceRoutes from './routes/device.js';
import libraryRoutes, { libraryFiles } from './routes/library.js';
import { nodeRoutes as p2pNode, apiRoutes as p2pApi } from './routes/p2p.js';
import { guestStream } from './p2p/watching.js';
import { touchFile } from './p2p/space.js';
import { requestLang, tr } from './i18n.js';

function cors(req, res, next) {
  // API працює з токенами (без cookie), тому дозволяємо будь-яке джерело — це потрібно мобільному застосунку.
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.set('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

function cleanupFiles(req) {
  if (!req.files) return;
  const all = Array.isArray(req.files) ? req.files : Object.values(req.files).flat();
  for (const f of all) fs.unlink(f.path, () => {});
}

function errorHandler(err, req, res, next) {
  cleanupFiles(req);
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return res.status(err.status).json({ ...err.extra, error: err.message });
  if (err instanceof multer.MulterError) {
    const messages = {
      LIMIT_FILE_SIZE: tr('Файл завеликий'),
      LIMIT_FILE_COUNT: tr('Забагато файлів за раз'),
      LIMIT_UNEXPECTED_FILE: tr('Неочікуване поле файлу'),
    };
    return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: messages[err.code] || err.message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: tr('Некоректний JSON') });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: tr('Запит завеликий') });
  console.error(err);
  res.status(500).json({ error: tr('Внутрішня помилка сервера') });
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'SAMEORIGIN'); // чужий сайт не сховає Здибанку під своїми кнопками
    next();
  });

  const api = express.Router();
  api.use(cors);
  api.use(express.json({ limit: '2mb' }));
  api.use(express.urlencoded({ extended: false, limit: '2mb' }));
  api.use(requestLang);
  api.get('/watching/stream/:key', guestStream);
  api.use(authOptional);
  // Публічні маршрути (server-info, login, register) — першими
  api.use(authRoutes);
  api.use(usersRoutes);
  api.use(friendsRoutes);
  api.use(wallRoutes);
  api.use(photosRoutes);
  api.use(videosRoutes);
  api.use(audioRoutes);
  api.use('/podcasts', podcastRoutes);
  api.use(['/listening', '/watching'], listeningRoutes);
  api.use(messagesRoutes);
  api.use(groupRoutes);
  api.use('/families', familyRoutes);
  api.use(notificationsRoutes);
  api.use(libraryRoutes);
  api.use(p2pApi);
  api.use(deviceRoutes);
  api.use((req, res) => res.status(404).json({ error: tr('Невідомий метод API') }));
  api.use(errorHandler);
  app.use('/api', api);

  // відео чи трек друга відкрили — він цінніший за давно не відкриване (коли бракує місця під файли друзів)
  app.use('/media/p2p', (req, res, next) => {
    touchFile(`p2p${req.path}`); // імена файлів друзів — хеш і розширення, без екранування
    next();
  });
  app.use('/media', cors, express.static(UPLOAD_DIR, {
    maxAge: '30d', immutable: true, index: false,
    setHeaders(res, file) {
      // Старі завантаження могли зберегти довільне розширення оригіналу.
      if (!knownMediaFile(file)) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', 'attachment');
      }
    },
  }));
  app.use('/media', (req, res) => res.status(404).end());
  // звук випусків подкастів — теж за підписаними посиланнями (з /api/podcasts)
  app.get('/library/podcast/0/:id', cors, episodeAudio);
  // файли з мережевого диска — за підписаними посиланнями, які видає /api/library
  app.use('/library', cors, libraryFiles);
  app.use('/library', (req, res) => res.status(404).end());
  // P2P: запити від вузлів друзів (кожен підписаний ключем пристрою)
  app.use('/p2p', p2pNode);
  app.use('/p2p', (req, res) => res.status(404).json({ error: tr('Невідомий запит') }));
  app.use('/p2p', (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: tr('Некоректний JSON') });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: tr('Запит завеликий') });
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error('P2P:', err);
    res.status(500).json({ error: tr('Внутрішня помилка вузла') });
  });

  // налаштування сервера для сторінки: WEB_LANG — мова для тих, хто її ще не вибирав (без неї — мова браузера,
  // web/js/lang.js); UPDATE_CHECK=0 — не питати GitHub про нову версію
  const page = { ...(config.webLang && { lang: config.webLang }), ...(!config.updateCheck && { updates: false }) };
  if (Object.keys(page).length) app.get('/config.js', async (req, res) => {
    const js = await fs.promises.readFile(path.join(config.webDir, 'config.js'), 'utf8');
    res.type('js').set('Cache-Control', 'no-cache').send(`${js}Object.assign(window.ZDYBANKA_CONFIG, ${JSON.stringify(page)});\n`);
  });
  app.use(express.static(config.webDir, { index: 'index.html', maxAge: 0 }));
  app.use((req, res) => res.status(404).sendFile('index.html', { root: config.webDir }));
  return app;
}
