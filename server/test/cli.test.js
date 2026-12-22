// Консольна утиліта (npm run device) і демо-дані (npm run demo) — окремими процесами, як їх запускає людина.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function dataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-cli-'));
  dirs.push(dir);
  return dir;
}

/** Запустити скрипт сервера з даними в dir; повертає { code, out }. */
function run(dir, script, ...args) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, TELEGRAM: '0' }, encoding: 'utf8',
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const cli = (dir, ...args) => run(dir, 'server/device-cli.js', ...args);
const sql = (dir, code) => run(dir, '-e', `import('./server/src/db.js').then(({ q }) => { ${code} })`);
const botFirst = (dir) => run(dir, '-e', "import('./server/src/telegram.js').then((m) => m.botUser())");

test('demo: створює людей (Олена — власниця), повторний запуск нічого не ламає', () => {
  const dir = dataDir();
  const first = run(dir, 'server/seed.js');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /olena, taras, maria, andriy/);
  const users = cli(dir, 'users').out;
  assert.match(users, /olena\s+Олена Коваль\s+власник/);
  assert.match(users, /taras\s+Тарас Шевчук\s+остання/);
  const again = run(dir, 'server/seed.js');
  assert.equal(again.code, 0);
  assert.match(again.out, /Демо-дані вже є/);
});

test('demo після появи бота новин: бот не «існуючий користувач», Олена — власниця', () => {
  const dir = dataDir();
  assert.equal(botFirst(dir).code, 0);
  const r = run(dir, 'server/seed.js');
  assert.ok(!/став другом/.test(r.out), r.out);
  assert.match(cli(dir, 'users').out, /olena\s+Олена Коваль\s+власник/);
  assert.ok(!/telegram/.test(cli(dir, 'users').out), 'бота в списку немає');
});

test('create: один обліковий запис на пристрій (бот новин — не рахується); логін перевіряється', () => {
  const dir = dataDir();
  botFirst(dir);
  assert.equal(cli(dir, 'create').code, 1);
  assert.equal(cli(dir, 'create', 'x', 'Ікс').code, 1, 'логін закороткий');
  const a = cli(dir, 'create', 'oleksii', 'Олексій', 'Поляков');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /Пароль: [a-z0-9]{10}/, 'пароль згенеровано');
  assert.match(cli(dir, 'users').out, /oleksii\s+Олексій Поляков\s+власник/);
  const b = cli(dir, 'create', 'olena', 'Олена');
  assert.equal(b.code, 1);
  assert.match(b.out, /вже є обліковий запис «oleksii»/);
});

test('password / logout / delete', () => {
  const dir = dataDir();
  run(dir, 'server/seed.js'); // як старий сервер: облікових записів кілька
  assert.equal(cli(dir, 'password', 'olena', '123').code, 1, 'закороткий пароль');
  assert.match(cli(dir, 'password', 'olena', 'newsecret').out, /змінено/);
  assert.equal(cli(dir, 'password', 'nobody').code, 1);
  assert.match(cli(dir, 'logout', 'olena').out, /Завершено сеансів: 0/);

  assert.equal(cli(dir, 'delete', 'taras').code, 1, 'без --yes не видаляє');
  assert.match(cli(dir, 'delete', 'olena', '--yes').out, /це власник пристрою/);
  assert.equal(cli(dir, 'delete', 'taras', '--yes').code, 0);
  assert.ok(!/taras/.test(cli(dir, 'users').out));
});

test('довідка й невідома команда', () => {
  const dir = dataDir();
  for (const name of ['frobnicate', 'admin', 'registration']) {
    const bad = cli(dir, name);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /Невідома команда/);
  }
  assert.match(cli(dir, 'help').out, /npm run device -- users/);
  assert.match(cli(dir, 'users').out, /Облікового запису ще немає/);
});

test('міграція 40: власник рівно один — найстарший адміністратор; інші облікові записи лишаються', () => {
  const dir = dataDir();
  run(dir, 'server/seed.js');
  botFirst(dir);
  const old = (admins) => sql(dir, `q.run("UPDATE users SET is_owner = login IN (${admins.map((l) => `'${l}'`).join(', ')})");
    q.run("INSERT OR REPLACE INTO settings(key, value) VALUES ('registration', 'open')");
    q.run('ALTER TABLE users RENAME COLUMN is_owner TO is_admin'); q.run('PRAGMA user_version = 39');`);
  const now = () => {
    const r = sql(dir, `console.log(JSON.stringify([q.all('SELECT login FROM users WHERE is_owner = 1').map((u) => u.login),
      q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0'), q.val("SELECT COUNT(*) FROM settings WHERE key = 'registration'")]))`);
    assert.equal(r.code, 0, r.out);
    return JSON.parse(r.out.trim().split('\n').at(-1));
  };
  assert.equal(old(['maria', 'taras']).code, 0);
  assert.deepEqual(now(), [['taras'], 4, 0]);
  assert.equal(old([]).code, 0);
  assert.deepEqual(now(), [['olena'], 4, 0], 'адміністратора не було — власник той, хто з’явився першим');

  // без людей (лише бот новин) власника ще немає
  const empty = dataDir();
  botFirst(empty);
  assert.equal(sql(empty, "q.run('ALTER TABLE users RENAME COLUMN is_owner TO is_admin'); q.run('PRAGMA user_version = 39');").code, 0);
  const r = sql(empty, "console.log(q.val('SELECT COUNT(*) FROM users WHERE is_owner = 1'), q.val('SELECT COUNT(*) FROM users'))");
  assert.match(r.out, /^0 1/, r.out);
});

test('міграції: стара база оновлюється до поточної версії без втрати даних', () => {
  const dir = dataDir();
  cli(dir, 'create', 'oleksii', 'Олексій', '', 'secret123');
  // відкочуємо номер версії й прибираємо таблицю з останньої міграції — як у базі до оновлення
  const undoSocial = "q.run('DROP TRIGGER audio_arrived'); q.run('DROP TRIGGER playlist_unfriend'); "
    + "q.run('DROP TRIGGER audio_unfriend'); q.run('DROP TRIGGER audio_personal_cleanup'); "
    + "q.run('DROP TRIGGER dialog_group_left'); "
    + ['dialog_settings', 'dialog_folders', 'message_pins', 'message_reactions', 'music_resume_mail', 'playlist_ops', 'playlist_closed', 'playlist_outbox', 'audio_wait', 'music_state', 'audio_personal', 'audio_playlist_members', 'audio_history', 'audio_favorites', 'audio_playlist_items', 'audio_playlists', 'family_members', 'family_entries', 'families', 'video_episodes', 'video_viewer', 'chat_outbox', 'chat_lines', 'chat_members', 'chat_groups', 'profile_layout', 'news_seen', 'news_read', 'bookmarks', 'bookmark_collections', 'post_photos'].map((t) => `q.run('DROP TABLE ${t}');`).join(' ')
    + " q.run('DROP INDEX posts_received'); q.run('DROP INDEX messages_reply'); "
    + ['audios album', 'audios track_no', 'messages file_state', 'audios cover', 'posts received_at', 'likes reaction', 'messages reply_id', 'messages reply_gid']
      .map((c) => `q.run('ALTER TABLE ${c.split(' ')[0]} DROP COLUMN ${c.split(' ')[1]}');`).join(' ');
  const undoMedia = undoSocial + " q.run('DROP TABLE p2p_removed'); q.run('DROP TABLE disk_audios'); q.run('DROP TABLE disk_watch'); q.run('DROP TABLE disk_videos'); q.run('DROP TABLE tg_photo_wait'); q.run('DROP TABLE p2p_tg'); q.run('DROP TABLE p2p_links'); q.run('DROP TABLE p2p_mail_devs'); "
    + ['videos_gid', 'audios_gid', 'user_audios_gid'].map((i) => `q.run('DROP INDEX ${i}');`).join(' ') + " q.run('DROP TABLE p2p_secrets'); "
    + ['videos gid', 'videos p2p_file', 'audios gid', 'audios p2p_file', 'user_audios gid', 'posts p2p_wait'].map((c) => `q.run('ALTER TABLE ${c.split(' ')[0]} DROP COLUMN ${c.split(' ')[1]}');`).join(' ');
  const undoMail = undoMedia + " q.run('DROP INDEX messages_gid'); q.run('DROP TABLE p2p_carriers'); q.run('DROP TABLE p2p_mail'); q.run('ALTER TABLE messages DROP COLUMN gid'); q.run('ALTER TABLE messages DROP COLUMN p2p_state');";
  const undoP2p = undoMail + ['users_p2p', 'posts_gid', 'photos_gid', 'comments_gid'].map((i) => `q.run('DROP INDEX ${i}');`).join(' ')
    + ['p2p_local', 'p2p_journals', 'p2p_entries', 'p2p_friends', 'p2p_people', 'p2p_blobs', 'p2p_need', 'p2p_gone', 'p2p_pairs'].map((t) => `q.run('DROP TABLE ${t}');`).join(' ')
    + ['users p2p_id', 'users is_remote', 'posts gid', 'photos gid', 'comments gid'].map((c) => `q.run('ALTER TABLE ${c.split(' ')[0]} DROP COLUMN ${c.split(' ')[1]}');`).join(' ');
  const back = sql(dir, `${undoP2p} q.run('DROP INDEX posts_ext'); q.run('ALTER TABLE posts DROP COLUMN ext_id'); q.run('DROP TABLE tg_channels'); q.run('ALTER TABLE users DROP COLUMN is_bot'); q.run('DROP TABLE library_tracks'); q.run('DROP TABLE library_folders'); q.run('ALTER TABLE users RENAME COLUMN is_owner TO is_admin'); q.run('PRAGMA user_version = 5');`);
  assert.equal(back.code, 0, back.out);
  const after = sql(dir, "console.log(q.val('PRAGMA user_version'), q.val('SELECT COUNT(*) FROM tg_channels'), q.val(\"SELECT login FROM users\"))");
  assert.equal(after.code, 0, after.out);
  const [version, channels, login] = after.out.trim().split(' ');
  assert.ok(Number(version) >= 6);
  assert.equal(channels, '0', 'каналів спершу немає — людина додає їх сама');
  assert.equal(login, 'oleksii');
});

test('міграція 35 (папки з фото): таблицю папок перебудовано, а пісні, історія перегляду й посилання на папки лишились', () => {
  const dir = dataDir();
  assert.equal(cli(dir, 'create', 'oleksii', 'Олексій', '', 'secret123').code, 0);
  // база до оновлення: старий CHECK лише для відео й музики, папки з піснями й історією перегляду
  const db = (code) => run(dir, '-e', `import('./server/src/db.js').then(({ db, q }) => { ${code} })`);
  const prep = db(`
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(\`CREATE TABLE lf_old (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('video', 'audio')), created_at INTEGER NOT NULL,
      smb_user TEXT NOT NULL DEFAULT '', smb_pass TEXT NOT NULL DEFAULT '');
      DROP TABLE library_folders; ALTER TABLE lf_old RENAME TO library_folders;\`);
    db.exec('PRAGMA foreign_keys = ON');
    const uid = q.val("SELECT id FROM users WHERE login = 'oleksii'");
    q.run("INSERT INTO library_folders(id, name, path, kind, created_at, smb_user, smb_pass) VALUES (3, 'Фільми', '/v', 'video', 1, '', ''), (7, 'Музика', 'smb://nas/m', 'audio', 2, 'nas', 'pw')");
    q.run("INSERT INTO library_tracks(folder_id, path) VALUES (7, 'a.mp3'), (7, 'b.mp3')");
    q.run("INSERT INTO disk_watch(user_id, folder_id, path, updated_at) VALUES (?, 3, 'f.mp4', 5)", uid);
    q.run('DROP TRIGGER dialog_group_left');
    q.run('DROP TABLE dialog_settings');
    q.run('DROP TABLE dialog_folders');
    q.run('DROP TABLE message_pins');
    q.run('DROP TABLE message_reactions');
    q.run('ALTER TABLE users RENAME COLUMN is_owner TO is_admin');
    q.run('PRAGMA user_version = 34');
  `);
  assert.equal(prep.code, 0, prep.out);
  const check = db(`
    const row = (sql) => q.get(sql);
    const out = {
      version: q.val('PRAGMA user_version'),
      folders: q.all('SELECT id, name, kind, smb_user, smb_pass FROM library_folders ORDER BY id'),
      tracks: q.val('SELECT COUNT(*) FROM library_tracks WHERE folder_id = 7'),
      watch: q.val('SELECT COUNT(*) FROM disk_watch WHERE folder_id = 3'),
      fk: q.val('PRAGMA foreign_keys'),
      broken: q.all('PRAGMA foreign_key_check').length,
    };
    q.run("INSERT INTO library_folders(name, path, kind, created_at) VALUES ('Фото', '/p', 'photo', 3)");
    // зовнішні ключі дивляться на нову таблицю: прибрали папку — зникли й її пісні
    q.run('DELETE FROM library_folders WHERE id = 7');
    out.tracksAfter = q.val('SELECT COUNT(*) FROM library_tracks');
    let bad = '';
    try { q.run("INSERT INTO library_folders(name, path, kind, created_at) VALUES ('x', '/x', 'docs', 4)"); } catch (e) { bad = e.message; }
    out.bad = bad;
    console.log(JSON.stringify(out));
  `);
  assert.equal(check.code, 0, check.out);
  const out = JSON.parse(check.out.trim().split('\n').at(-1));
  assert.ok(out.version >= 35);
  assert.deepEqual(out.folders, [
    { id: 3, name: 'Фільми', kind: 'video', smb_user: '', smb_pass: '' },
    { id: 7, name: 'Музика', kind: 'audio', smb_user: 'nas', smb_pass: 'pw' },
  ]);
  assert.deepEqual([out.tracks, out.watch, out.fk, out.broken], [2, 1, 1, 0]);
  assert.equal(out.tracksAfter, 0);
  assert.match(out.bad, /CHECK/);
});
