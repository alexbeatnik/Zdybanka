// Демо-наповнення: кілька людей, друзі, записи, фото, музика, повідомлення.
// Запуск: npm run demo   (усі демо-користувачі мають пароль demo1234)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { q, tx } from './src/db.js';
import { UPLOAD_DIR } from './src/config.js';
import { hashPassword } from './src/auth.js';
import { systemAlbum } from './src/models.js';
import { initialStatus } from './src/media.js';

const now = Math.floor(Date.now() / 1000);
const ago = (min) => now - Math.round(min * 60);

/* ---------- Генерація картинок і звуку без зовнішніх бібліотек ---------- */

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));

/** Пейзаж: небо, сонце, гори, вода. */
function landscape(seed) {
  const rnd = mulberry(seed);
  const sky1 = [rnd() * 80 + 60, rnd() * 80 + 120, 230];
  const sky2 = [250, rnd() * 60 + 180, rnd() * 80 + 140];
  const sun = { x: rnd() * 500 + 70, y: rnd() * 120 + 60, r: rnd() * 25 + 25 };
  const peaks = Array.from({ length: 5 }, () => ({ x: rnd() * 640, h: rnd() * 140 + 80, w: rnd() * 180 + 120 }));
  const mount = [rnd() * 40 + 50, rnd() * 50 + 80, rnd() * 50 + 70];
  return png(640, 480, (x, y) => {
    const water = y > 360;
    const t = Math.min(1, y / 360);
    let c = [0, 1, 2].map((i) => sky1[i] * (1 - t) + sky2[i] * t);
    const d = Math.hypot(x - sun.x, y - sun.y);
    if (d < sun.r) c = [255, 240, 190];
    else if (d < sun.r * 2.2) c = c.map((v, i) => v + (1 - (d - sun.r) / (sun.r * 1.2)) * ([255, 220, 150][i] - v) * 0.5);
    let ground = 360;
    for (const p of peaks) ground = Math.min(ground, 360 - Math.max(0, p.h * (1 - Math.abs(x - p.x) / p.w)));
    if (y > ground && !water) c = mount.map((v) => v * (0.7 + 0.3 * ((y - ground) / 120)));
    if (water) {
      const ry = 720 - y;
      c = [40 + (ry / 360) * 60, 90 + (ry / 360) * 70, 150 + (ry / 360) * 60];
      if (Math.abs(x - sun.x) < sun.r * 0.8 && Math.sin(y * 0.8) > 0.2) c = [240, 220, 170];
    }
    return c.map(clamp);
  });
}

/** Простий «портрет» для аватарки. */
function portrait(seed) {
  const rnd = mulberry(seed);
  const bg = [rnd() * 100 + 120, rnd() * 100 + 120, rnd() * 100 + 140];
  const skin = [[241, 200, 170], [224, 172, 135], [198, 145, 110]][Math.floor(rnd() * 3)];
  const hair = [[60, 40, 30], [150, 100, 50], [30, 30, 35], [200, 160, 90]][Math.floor(rnd() * 4)];
  const shirt = [rnd() * 200, rnd() * 200, rnd() * 200];
  return png(300, 300, (x, y) => {
    let c = bg.map((v) => v - y * 0.15);
    if (Math.hypot(x - 150, y - 330) < 140) c = shirt;
    if (Math.hypot(x - 150, y - 125) < 72 && y < 120) c = hair;
    if (Math.hypot((x - 150) * 1.1, y - 140) < 60) c = skin;
    if (Math.hypot(x - 128, y - 132) < 6 || Math.hypot(x - 172, y - 132) < 6) c = [40, 40, 40];
    if (Math.abs(Math.hypot(x - 150, y - 150) - 24) < 2.5 && y > 160) c = [150, 70, 70];
    return c.map(clamp);
  });
}

function mulberry(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Коротка мелодія у WAV. */
function melody(notes, bpm = 120) {
  const rate = 22050;
  const beat = 60 / bpm;
  const total = notes.reduce((s, n) => s + n[1], 0) * beat;
  const samples = Math.ceil(total * rate);
  const data = Buffer.alloc(samples * 2);
  let pos = 0;
  for (const [midi, len] of notes) {
    const n = Math.floor(len * beat * rate);
    const f = midi ? 440 * 2 ** ((midi - 69) / 12) : 0;
    for (let i = 0; i < n && pos < samples; i++, pos++) {
      const env = Math.min(1, i / 300) * Math.max(0, 1 - i / n) ** 0.6;
      const v = f ? (Math.sin((2 * Math.PI * f * i) / rate) * 0.6 + Math.sin((4 * Math.PI * f * i) / rate) * 0.2) * env : 0;
      data.writeInt16LE(Math.round(v * 12000), pos * 2);
    }
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return { buf: Buffer.concat([h, data]), duration: total };
}

function save(dir, ext, buf) {
  const name = `${crypto.randomBytes(16).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, dir, name), buf);
  return `${dir}/${name}`;
}

/* ---------- Дані ---------- */

const PEOPLE = [
  { login: 'olena', first: 'Олена', last: 'Коваль', sex: 1, city: 'Київ', hometown: 'Полтава', birthday: '1990-04-12', status: 'Весна — найкращий час для нових починань 🌷', interests: 'фотографія, подорожі, йога', music: 'Океан Ельзи, Jamala, ONUKA' },
  { login: 'taras', first: 'Тарас', last: 'Шевчук', sex: 2, city: 'Львів', hometown: 'Львів', birthday: '1987-03-09', status: 'Кава, код і велосипед', interests: 'велоспорт, програмування, настільні ігри', movies: 'Тіні забутих предків, Інтерстеллар' },
  { login: 'maria', first: 'Марія', last: 'Мельник', sex: 1, city: 'Київ', hometown: 'Чернігів', birthday: '1995-11-23', status: '', interests: 'кулінарія, садівництво', books: 'Лісова пісня, Маленький принц' },
  { login: 'andriy', first: 'Андрій', last: 'Бондар', sex: 2, city: 'Одеса', hometown: 'Одеса', birthday: '1982-07-30', status: 'На рибалці 🎣', activities: 'інженер-електрик', games: 'шахи, Heroes III' },
];

const SONGS = [
  { artist: 'Домашній оркестр', title: 'Ранкова кава', album: 'Сонячний ранок', notes: [[60, 1], [64, 1], [67, 1], [72, 2], [71, 1], [67, 1], [69, 2], [65, 1], [64, 1], [62, 2], [60, 2]] },
  { artist: 'Сусіди з п’ятого', title: 'Вечірній двір', album: 'Наш двір', notes: [[57, 1], [60, 1], [64, 2], [62, 1], [60, 1], [59, 2], [57, 1], [55, 1], [57, 4]] },
  { artist: 'Тарас Шевчук', title: 'Велосипедна', album: 'На колесах', notes: [[67, 0.5], [69, 0.5], [71, 1], [74, 1], [71, 0.5], [69, 0.5], [67, 2], [64, 1], [66, 1], [67, 2]] },
  { artist: 'Олена Коваль', title: 'Колискова для кота', album: 'Тихі вечори', notes: [[64, 2], [62, 1], [60, 1], [62, 2], [64, 2], [64, 2], [64, 4]] },
];

function main() {
  const existing = q.get('SELECT * FROM users WHERE is_bot = 0 AND is_remote = 0 ORDER BY id LIMIT 1'); // службовий бот новин — не людина
  if (q.get("SELECT 1 FROM users WHERE login = 'olena'")) {
    console.log('Демо-дані вже є (користувач olena існує). Нічого не змінено.');
    return;
  }

  tx(() => {
    const ids = {};
    const pw = hashPassword('demo1234');
    PEOPLE.forEach((p, i) => {
      const id = q.run(
        `INSERT INTO users(login, password_hash, first_name, last_name, sex, city, hometown, birthday, status, interests, music, movies, books, activities, games, is_admin, created_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.login, pw, p.first, p.last, p.sex, p.city, p.hometown, p.birthday, p.status, p.interests || '', p.music || '', p.movies || '', p.books || '', p.activities || '', p.games || '',
        existing ? 0 : i === 0 ? 1 : 0, ago(60 * 24 * 30), ago(i * 37 + 3),
      ).id;
      ids[p.login] = id;
      const album = systemAlbum(id, 'profile');
      const file = save('photos', '.png', portrait(id * 7 + 1));
      const ph = q.run('INSERT INTO photos(owner_id, album_id, file, width, height, created_at) VALUES (?, ?, ?, 300, 300, ?)', id, album.id, file, ago(60 * 24 * 20)).id;
      q.run('UPDATE users SET avatar = ?, avatar_photo_id = ? WHERE id = ?', file, ph, id);
    });
    const all = Object.values(ids);
    if (existing) all.push(existing.id);

    const befriend = (a, b) => {
      q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', a, b, ago(60 * 24 * 10));
      q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', b, a, ago(60 * 24 * 10));
    };
    befriend(ids.olena, ids.taras);
    befriend(ids.olena, ids.maria);
    befriend(ids.taras, ids.andriy);
    befriend(ids.maria, ids.andriy);
    if (existing) {
      befriend(existing.id, ids.olena);
      befriend(existing.id, ids.taras);
      q.run('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES (?, ?, ?)', ids.andriy, existing.id, ago(30));
    }

    // Альбом з пейзажами в Олени
    const t = ago(60 * 24 * 3);
    const album = q.run("INSERT INTO albums(owner_id, title, description, created_at, updated_at) VALUES (?, 'Карпати 2026', 'Тиждень у горах — Говерла, озера й туман зранку.', ?, ?)", ids.olena, t, t).id;
    const photoIds = [];
    for (let i = 0; i < 6; i++) {
      photoIds.push(q.run('INSERT INTO photos(owner_id, album_id, file, width, height, caption, created_at) VALUES (?, ?, ?, 640, 480, ?, ?)',
        ids.olena, album, save('photos', '.png', landscape(100 + i)), i === 0 ? 'Світанок над Говерлою' : '', t + i).id);
    }

    // Музика
    const audioIds = SONGS.map((s, i) => {
      const m = melody(s.notes, 100 + i * 10);
      const owner = i === 2 ? ids.taras : ids.olena;
      const aid = q.run('INSERT INTO audios(owner_id, artist, title, file, duration, created_at, status, album, track_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', owner, s.artist, s.title, save('audio', '.wav', m.buf), m.duration, ago(60 * 24 * 5 - i), initialStatus('audio'), s.album, 1).id;
      for (const u of all) if ((u + i) % 2 === 0 || u === owner) q.run('INSERT OR IGNORE INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', u, aid, ago(60 * 24 * 4 - i));
      return aid;
    });

    // Записи
    const post = (author, ownerType, ownerId, text, min, extra = {}) => q.run(
      'INSERT INTO posts(author_id, owner_type, owner_id, text, photo_id, audio_id, repost_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      author, ownerType, ownerId, text, extra.photo || null, extra.audio || null, extra.repost || null, ago(min),
    ).id;
    const p1 = post(ids.olena, 'user', ids.olena, 'Повернулась із Карпат! Фото вже в альбомі «Карпати 2026». Хто наступного року з нами?', 60 * 20, { photo: photoIds[0] });
    const p2 = post(ids.taras, 'user', ids.taras, 'Сусіди, у суботу о 10:00 суботник біля під’їзду. Рукавиці й мішки будуть, з вас — гарний настрій 🙂', 60 * 5);
    const p3 = post(ids.maria, 'user', ids.olena, 'Олено, які ж гарні фото! Особливо світанок 😍', 60 * 19);
    post(ids.taras, 'user', ids.taras, 'Записав нову мелодію на синтезаторі. Оцініть!', 60 * 30, { audio: audioIds[2] });
    post(ids.andriy, 'user', ids.andriy, 'У суботу шашлики на березі озера! Я беру мангал і вугілля. Хто бере гітару?', 60 * 2);
    post(ids.maria, 'user', ids.maria, 'Хто знає гарний рецепт борщу з квасолею? Поділіться, будь ласка 🙏', 60 * 8);
    post(ids.andriy, 'user', ids.andriy, '', 60 * 3, { repost: p1 });
    if (existing) post(ids.olena, 'user', existing.id, 'Привіт! Рада, що ти теж тут 👋', 45);

    const comment = (type, id, author, text, min) => q.run('INSERT INTO comments(target_type, target_id, author_id, text, created_at) VALUES (?, ?, ?, ?, ?)', type, id, author, text, ago(min));
    comment('post', p1, ids.taras, 'Я з вами! Тільки цього разу без дощу, будь ласка 😄', 60 * 18);
    comment('post', p1, ids.maria, 'Неймовірно красиво!', 60 * 17);
    comment('post', p1, ids.olena, 'Тарасе, дощ не замовляла, обіцяю 🙂', 60 * 16);
    comment('post', p2, ids.maria, 'Буду! Принесу термос з чаєм.', 60 * 4);
    comment('post', p3, ids.olena, 'Дякую, Марійко ❤️', 60 * 18);
    comment('photo', photoIds[0], ids.andriy, 'Шпалери на робочий стіл готові!', 60 * 10);

    const like = (type, id, user) => q.run('INSERT OR IGNORE INTO likes(target_type, target_id, user_id, created_at) VALUES (?, ?, ?, ?)', type, id, user, ago(60));
    for (const u of [ids.taras, ids.maria, ids.andriy]) like('post', p1, u);
    for (const u of [ids.olena, ids.maria]) like('post', p2, u);
    like('photo', photoIds[0], ids.taras);

    // Повідомлення
    const msg = (from, to, text, min, read = 1) => q.run('INSERT INTO messages(from_id, to_id, text, created_at, is_read) VALUES (?, ?, ?, ?, ?)', from, to, text, ago(min), read);
    msg(ids.taras, ids.olena, 'Привіт! Скинеш потім фото з Карпат у кращій якості?', 60 * 15);
    msg(ids.olena, ids.taras, 'Привіт! Так, вони вже в альбомі, бери будь-які 🙂', 60 * 14.9);
    msg(ids.taras, ids.olena, 'Дякую! Те, що зі світанком — просто 🔥', 60 * 14.8);
    if (existing) {
      msg(ids.olena, existing.id, 'Привіт! Як тобі наша нова мережа?', 30, 0);
      msg(ids.olena, existing.id, 'До речі, у суботу суботник — приходь 🙂', 29, 0);
      q.run("INSERT INTO notifications(user_id, actor_id, type, object_type, object_id, created_at) VALUES (?, ?, 'poke', 'user', ?, ?)", existing.id, ids.maria, ids.maria, ago(20));
    }
  });

  console.log('Готово! Демо-користувачі: olena, taras, maria, andriy — пароль demo1234');
  if (existing) console.log(`Користувач «${existing.login}» став другом Олени й Тараса та отримав кілька повідомлень.`);
}

main();
