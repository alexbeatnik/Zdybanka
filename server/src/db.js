import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config, UPLOAD_DIR } from './config.js';
import { resetIfAsked } from './reset.js';
import { DB_FILE, moveOldDb } from './dbfile.js';

resetIfAsked(); // «Очистити профіль»: до того, як відкрити базу

for (const dir of ['.private', 'photos', 'videos', 'thumbs', 'audio', 'avatars', 'messages', 'p2p']) {
  fs.mkdirSync(path.join(UPLOAD_DIR, dir), { recursive: true });
}

moveOldDb(config.dataDir); // база з версії до перейменування застосунку
const dbFile = path.join(config.dataDir, DB_FILE);
export const db = new DatabaseSync(dbFile);
// у базі ключі пристрою, листування й паролі NAS: іншим користувачам цього комп’ютера її не читати (файли -wal і -shm
// SQLite створює з тими самими правами). На дисках без прав доступу (exFAT, SMB) не вийде — працюємо й так.
try {
  fs.chmodSync(dbFile, 0o600);
} catch {}
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;`);
// Вбудований lower() у SQLite розуміє лише латиницю — для пошуку кирилицею реєструємо свій.
db.function('ulower', { deterministic: true }, (s) => (s === null || s === undefined ? s : String(s).toLowerCase()));

const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    login TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL DEFAULT '',
    sex INTEGER NOT NULL DEFAULT 0,
    birthday TEXT NOT NULL DEFAULT '',
    hometown TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    relationship INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT '',
    about TEXT NOT NULL DEFAULT '',
    interests TEXT NOT NULL DEFAULT '',
    activities TEXT NOT NULL DEFAULT '',
    music TEXT NOT NULL DEFAULT '',
    movies TEXT NOT NULL DEFAULT '',
    books TEXT NOT NULL DEFAULT '',
    games TEXT NOT NULL DEFAULT '',
    quotes TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '',
    school TEXT NOT NULL DEFAULT '',
    university TEXT NOT NULL DEFAULT '',
    job TEXT NOT NULL DEFAULT '',
    avatar TEXT,
    avatar_photo_id INTEGER,
    theme TEXT NOT NULL DEFAULT 'auto',
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used INTEGER NOT NULL
  );
  CREATE INDEX tokens_user ON tokens(user_id);

  CREATE TABLE friend_requests (
    from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (from_id, to_id)
  );
  CREATE INDEX friend_requests_to ON friend_requests(to_id);

  CREATE TABLE friends (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id)
  );

  CREATE TABLE communities (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'group',
    avatar TEXT,
    event_date INTEGER,
    place TEXT NOT NULL DEFAULT '',
    creator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE community_members (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (community_id, user_id)
  );
  CREATE INDEX community_members_user ON community_members(user_id);

  CREATE TABLE albums (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'normal',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX albums_owner ON albums(owner_id);

  CREATE TABLE photos (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    caption TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX photos_album ON photos(album_id, id);
  CREATE INDEX photos_owner ON photos(owner_id, id);

  CREATE TABLE videos (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    file TEXT NOT NULL,
    thumb TEXT,
    duration REAL NOT NULL DEFAULT 0,
    views INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX videos_owner ON videos(owner_id, id);

  CREATE TABLE audios (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    artist TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    file TEXT NOT NULL,
    duration REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE user_audios (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    audio_id INTEGER NOT NULL REFERENCES audios(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, audio_id)
  );

  CREATE TABLE posts (
    id INTEGER PRIMARY KEY,
    author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_type TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
    video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
    audio_id INTEGER REFERENCES audios(id) ON DELETE SET NULL,
    repost_id INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX posts_owner ON posts(owner_type, owner_id, id);
  CREATE INDEX posts_author ON posts(author_id, id);
  CREATE INDEX posts_repost ON posts(repost_id);

  CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    target_type TEXT NOT NULL,
    target_id INTEGER NOT NULL,
    author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX comments_target ON comments(target_type, target_id, id);

  CREATE TABLE likes (
    target_type TEXT NOT NULL,
    target_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (target_type, target_id, user_id)
  );

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL DEFAULT '',
    photo TEXT,
    created_at INTEGER NOT NULL,
    is_read INTEGER NOT NULL DEFAULT 0,
    del_from INTEGER NOT NULL DEFAULT 0,
    del_to INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX messages_pair ON messages(from_id, to_id, id);
  CREATE INDEX messages_to ON messages(to_id, is_read);

  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    object_type TEXT NOT NULL DEFAULT '',
    object_id INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    is_read INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX notifications_user ON notifications(user_id, id);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2: власне оформлення — тема (auto/light/dark) та акцентний колір
  `
  ALTER TABLE users ADD COLUMN accent TEXT NOT NULL DEFAULT 'teal';
  UPDATE users SET theme = 'auto' WHERE theme NOT IN ('auto', 'light', 'dark');
  `,
  // 3: стиснення медіа — статус обробки, розмір файлу, відкладене видалення оригіналів
  `
  ALTER TABLE videos ADD COLUMN status TEXT NOT NULL DEFAULT 'ready';
  ALTER TABLE videos ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE audios ADD COLUMN status TEXT NOT NULL DEFAULT 'ready';
  ALTER TABLE audios ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE pending_deletes (
    path TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  `,
  // 4: сімейний стан більше не ведеться — прибираємо поле разом зі збереженими даними
  `
  ALTER TABLE users DROP COLUMN relationship;
  `,
  // 5: відео й аудіо в особистих повідомленнях — файлом з пристрою або з «Моїх відео» / «Моєї музики»
  `
  ALTER TABLE messages ADD COLUMN media TEXT;
  ALTER TABLE messages ADD COLUMN media_kind TEXT;
  ALTER TABLE messages ADD COLUMN media_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN media_thumb TEXT;
  ALTER TABLE messages ADD COLUMN media_duration REAL NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN media_status TEXT NOT NULL DEFAULT 'ready';
  ALTER TABLE messages ADD COLUMN media_size INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL;
  ALTER TABLE messages ADD COLUMN audio_id INTEGER REFERENCES audios(id) ON DELETE SET NULL;
  `,  // 6: новини з публічних Telegram-каналів — службовий автор, позначка імпортованих дописів, список каналів
  `
  ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE posts ADD COLUMN ext_id TEXT;
  CREATE UNIQUE INDEX posts_ext ON posts(ext_id) WHERE ext_id IS NOT NULL;
  CREATE TABLE tg_channels (
    username TEXT PRIMARY KEY COLLATE NOCASE,
    community_id INTEGER REFERENCES communities(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_post INTEGER NOT NULL DEFAULT 0,
    checked_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL
  );
  -- каналів спершу немає: людина додає їх сама в панелі адміністрування
  `,
  // 7: медіатека з мережевого диска — папки з відео чи музикою, які власник пристрою підключив у системі
  `
  CREATE TABLE library_folders (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('video', 'audio')),
    created_at INTEGER NOT NULL
  );
  `,
  // 8: музика з диска одним списком — прочитані теги, щоб після перезапуску не читати їх знову
  `
  CREATE TABLE library_tracks (
    id INTEGER PRIMARY KEY,
    folder_id INTEGER NOT NULL REFERENCES library_folders(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mtime INTEGER NOT NULL DEFAULT 0,
    tagged INTEGER NOT NULL DEFAULT 0,
    artist TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    track INTEGER NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    UNIQUE (folder_id, path)
  );
  `,
  // 9: P2P — у кожної людини свої ключі й журнал; друзі з інших вузлів живуть у users як is_remote,
  // а їхні дописи, фото, коментарі й вподобання мають глобальний gid («ключ пристрою:номер запису»)
  `
  ALTER TABLE users ADD COLUMN p2p_id TEXT;
  ALTER TABLE users ADD COLUMN is_remote INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX users_p2p ON users(p2p_id) WHERE p2p_id IS NOT NULL;
  ALTER TABLE posts ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX posts_gid ON posts(gid) WHERE gid IS NOT NULL;
  ALTER TABLE photos ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX photos_gid ON photos(gid) WHERE gid IS NOT NULL;
  ALTER TABLE comments ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX comments_gid ON comments(gid) WHERE gid IS NOT NULL;

  -- ключі людей цього вузла: особа (id) і пристрій (dev) з сертифікатом
  CREATE TABLE p2p_local (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    id_pub TEXT NOT NULL,
    id_key TEXT NOT NULL,
    dev_pub TEXT NOT NULL,
    dev_key TEXT NOT NULL,
    cert TEXT NOT NULL
  );
  -- журнали: свої й друзів (і друзів, яких ми «везем» іншим)
  CREATE TABLE p2p_journals (
    dev TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    cert TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    hash TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX p2p_journals_id ON p2p_journals(id);
  -- state: 0 — ще не застосовано, 1 — застосовано, 2 — пропущено, 3 — невідомий вид (спробуємо після оновлення)
  CREATE TABLE p2p_entries (
    dev TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    t INTEGER NOT NULL,
    body TEXT NOT NULL,
    state INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dev, seq)
  );
  CREATE INDEX p2p_entries_pending ON p2p_entries(state) WHERE state != 1;
  -- кого кожна особа назвала другом у своєму журналі: від цього залежить, кому віддавати її журнал
  CREATE TABLE p2p_friends (
    id TEXT NOT NULL,
    friend TEXT NOT NULL,
    PRIMARY KEY (id, friend)
  );
  CREATE INDEX p2p_friends_friend ON p2p_friends(friend);
  -- останні зміни профілю й аватарки (у людини може бути кілька пристроїв)
  CREATE TABLE p2p_people (
    id TEXT PRIMARY KEY,
    profile_t INTEGER NOT NULL DEFAULT 0,
    avatar_t INTEGER NOT NULL DEFAULT 0,
    synced_at INTEGER NOT NULL DEFAULT 0
  );
  -- файли за хешем: свої (щоб віддавати друзям) і отримані
  CREATE TABLE p2p_blobs (
    hash TEXT PRIMARY KEY,
    file TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0
  );
  -- файли, які ще треба забрати в друзів
  CREATE TABLE p2p_need (
    hash TEXT PRIMARY KEY,
    file TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  );
  -- видалені об’єкти: щоб запізнілі коментарі й вподобання до них не чекали вічно
  CREATE TABLE p2p_gone (gid TEXT PRIMARY KEY);
  -- знайомство: commit і числа сторін, код, адреса вузла
  CREATE TABLE p2p_pairs (
    local_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    incoming INTEGER NOT NULL,
    commit_hash TEXT NOT NULL DEFAULT '',
    na TEXT NOT NULL DEFAULT '',
    nb TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL DEFAULT '',
    node TEXT NOT NULL DEFAULT '',
    base TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (local_id, remote_id)
  );
  `,
  // 10: особисті повідомлення друзям з інших вузлів — зашифрована пошта
  `
  -- ключ X25519 пристрою: ним друзі шифрують листи (відкритий — у сертифікаті пристрою)
  ALTER TABLE p2p_local ADD COLUMN box_pub TEXT NOT NULL DEFAULT '';
  ALTER TABLE p2p_local ADD COLUMN box_key TEXT NOT NULL DEFAULT '';
  -- повідомлення з другом з іншого вузла: id конверта й (для своїх) стан доставки: wait | carry | done
  ALTER TABLE messages ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX messages_gid ON messages(gid) WHERE gid IS NOT NULL;
  ALTER TABLE messages ADD COLUMN p2p_state TEXT;
  -- конверти: свої (own = 1, поки адресат не забере) і чужі, які ми везем спільному другові (own = 0)
  CREATE TABLE p2p_mail (
    id TEXT PRIMARY KEY,
    k TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    body TEXT NOT NULL,
    own INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    done_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX p2p_mail_to ON p2p_mail(to_id) WHERE done_at = 0;
  -- кому з друзів ми вже віддали свій конверт, щоб передати
  CREATE TABLE p2p_carriers (
    mail_id TEXT NOT NULL REFERENCES p2p_mail(id) ON DELETE CASCADE,
    carrier TEXT NOT NULL,
    PRIMARY KEY (mail_id, carrier)
  );
  `,
  // 11: відео й музика між вузлами — у журналі (gid) і в повідомленнях (зашифровані файли)
  `
  ALTER TABLE videos ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX videos_gid ON videos(gid) WHERE gid IS NOT NULL;
  ALTER TABLE audios ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX audios_gid ON audios(gid) WHERE gid IS NOT NULL;
  -- який файл свого відео чи треку вже є в журналі (після стиснення файл інший — друзям піде правка)
  ALTER TABLE videos ADD COLUMN p2p_file TEXT;
  ALTER TABLE audios ADD COLUMN p2p_file TEXT;
  -- запис із відео чи треком, які ще стискаються: у журнал піде, коли файл буде готовий
  ALTER TABLE posts ADD COLUMN p2p_wait INTEGER NOT NULL DEFAULT 0;
  -- запис «трек у моїй музиці» в журналі людини
  ALTER TABLE user_audios ADD COLUMN gid TEXT;
  CREATE UNIQUE INDEX user_audios_gid ON user_audios(gid) WHERE gid IS NOT NULL;
  -- скільки важить файл, який ще треба забрати (дрібне — спершу)
  ALTER TABLE p2p_need ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
  -- зашифровані файли листа (хеші): їх віддають разом з листом і прибирають після «доставлено»
  ALTER TABLE p2p_mail ADD COLUMN blobs TEXT NOT NULL DEFAULT '[]';
  -- отриманий зашифрований файл: чим розшифрувати й куди покласти
  CREATE TABLE p2p_secrets (
    hash TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    dest TEXT NOT NULL,
    message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    mail_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    user_id INTEGER NOT NULL
  );
  `,
  // 12: свої пристрої — прив’язка нового й повідомлення між ними
  `
  -- прив’язка: вхідні заявки «це мій пристрій» (на старому) і вихідна (на новому)
  CREATE TABLE p2p_links (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    incoming INTEGER NOT NULL,
    person TEXT NOT NULL,
    dev TEXT NOT NULL,
    cert TEXT NOT NULL,
    commit_hash TEXT NOT NULL DEFAULT '',
    n_new TEXT NOT NULL DEFAULT '',
    n_old TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL DEFAULT '',
    node TEXT NOT NULL DEFAULT '',
    base TEXT NOT NULL DEFAULT '',
    -- wait — чекає підтвердження; ok — підтверджено (ключ запечатано в secret); done — ключ забрано; no — відхилено
    state TEXT NOT NULL DEFAULT 'wait',
    secret TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, incoming, dev)
  );
  -- листи між своїми пристроями (k = 'sync'): хто з них уже забрав конверт, а хто — і файли з нього
  CREATE TABLE p2p_mail_devs (
    mail_id TEXT NOT NULL REFERENCES p2p_mail(id) ON DELETE CASCADE,
    dev TEXT NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0,
    got INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (mail_id, dev)
  );
  -- файл зі свого іншого пристрою: розшифрувавши, кажемо «отримав» своїм, а не «доставлено» другові
  ALTER TABLE p2p_secrets ADD COLUMN sync INTEGER NOT NULL DEFAULT 0;
  `,
  // 13: місце під відео й музику друзів
  `
  -- коли файл друга востаннє відкривали (с); 0 — не відкривали
  ALTER TABLE p2p_blobs ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0;
  -- людина попросила завантажити цей файл (с); held — не вмістився в межу, чекає на місце
  ALTER TABLE p2p_need ADD COLUMN want_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE p2p_need ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS videos_file ON videos(file);
  CREATE INDEX IF NOT EXISTS audios_file ON audios(file);
  `,
  // 14: папка на NAS напряму по SMB (path — адреса smb://nas.local/Video): логін і пароль до NAS; без пароля — гість
  `
  ALTER TABLE library_folders ADD COLUMN smb_user TEXT NOT NULL DEFAULT '';
  ALTER TABLE library_folders ADD COLUMN smb_pass TEXT NOT NULL DEFAULT '';
  `,
  // 15: Telegram-канали й підписки людини однакові на всіх її пристроях: останній відомий стан кожного каналу.
  // added — канал у списку, sub — людина підписана (новини в стрічці), t — коли це стало так (мс; перемагає пізніше)
  `
  CREATE TABLE p2p_tg (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username TEXT NOT NULL COLLATE NOCASE,
    added INTEGER NOT NULL DEFAULT 0,
    sub INTEGER NOT NULL DEFAULT 0,
    t INTEGER NOT NULL,
    PRIMARY KEY (user_id, username)
  );
  `,
  // 16: фото новин з Telegram, відкладені через мобільний інтернет («лише текст»): докачуються через Wi‑Fi за адресою,
  // навіть коли допис уже зник зі сторінки каналу. tries — скільки разів не далося
  `
  CREATE TABLE tg_photo_wait (
    ext_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  );
  `,
  // 17: відео з диска, додані людиною до «Моїх відео» (diskvideos.js): звідки взято — щоб не додати двічі
  // й щоб після перезапуску сервера доробити копію, яка ще готувалася (status = 'importing')
  `
  CREATE TABLE disk_videos (
    video_id INTEGER PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL,
    path TEXT NOT NULL
  );
  CREATE INDEX disk_videos_src ON disk_videos(user_id, folder_id, path);
  `,
  // 18: історія перегляду відео з диска (watch.js): де людина зупинилася в кожному файлі; next_path — наступний
  // файл у папці, щоб після досмотреного «Продовжити перегляд» запропонував його
  `
  CREATE TABLE disk_watch (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES library_folders(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    position REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    next_path TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, folder_id, path)
  );
  CREATE INDEX disk_watch_recent ON disk_watch(user_id, updated_at);
  `,
  // 19: пісні з диска в «Моїй музиці» (diskmusic.js): одна копія на файл — хто додасть його другим, отримує ту саму
  `
  CREATE TABLE disk_audios (
    audio_id INTEGER PRIMARY KEY REFERENCES audios(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL,
    path TEXT NOT NULL
  );
  CREATE INDEX disk_audios_src ON disk_audios(folder_id, path);
  `,
  // 20: звідки взято пісні й відео — лише для папок, що є: номер прибраної папки могла отримати нова (routes/library.js)
  `
  DELETE FROM disk_audios WHERE folder_id NOT IN (SELECT id FROM library_folders);
  DELETE FROM disk_videos WHERE folder_id NOT IN (SELECT id FROM library_folders);
  DELETE FROM disk_watch WHERE folder_id NOT IN (SELECT id FROM library_folders);
  `,
  // 21: прибрані свої пристрої (запис device_del, див. docs/P2P.md, «Свої пристрої»). person — особа, яка прибрала:
  // позначка діє, лише коли це та сама особа, що й у журналу пристрою. upto — до якого запису його журнал ще
  // приймаємо (найбільший з усіх device_del), at — коли прибрано (мс)
  `
  CREATE TABLE p2p_removed (
    dev TEXT NOT NULL,
    person TEXT NOT NULL,
    upto INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL,
    PRIMARY KEY (dev, person)
  );
  `,
  // 22: додаткові фото, закладки, реакції, цитати й місцевий час отримання з іншого вузла
  `
  ALTER TABLE posts ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX posts_received ON posts(received_at DESC) WHERE received_at > 0;
  CREATE TABLE post_photos (
    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    PRIMARY KEY (post_id, photo_id)
  );
  CREATE TABLE bookmarks (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, post_id)
  );
  CREATE INDEX bookmarks_post ON bookmarks(post_id);
  ALTER TABLE likes ADD COLUMN reaction TEXT NOT NULL DEFAULT '❤️';
  ALTER TABLE messages ADD COLUMN reply_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
  ALTER TABLE messages ADD COLUMN reply_gid TEXT;
  CREATE INDEX messages_reply ON messages(reply_id);
  `,
  // 23. Оформлення профілю й прочитані канали цього користувача.
  `
  CREATE TABLE profile_layout (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    cover_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
    pinned_id INTEGER REFERENCES posts(id) ON DELETE SET NULL
  );
  CREATE TABLE news_read (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    last_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, channel_id)
  );
  `,
  // 24. Обкладинка треку на цьому вузлі.
  `
  ALTER TABLE audios ADD COLUMN cover TEXT;
  `,
  // 25. Групи. Копії на вузлі учасника розділені за обліковим записом.
  `
  CREATE TABLE chat_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    gid TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    replica INTEGER NOT NULL DEFAULT 0,
    host_dev TEXT,
    title TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    roster TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    UNIQUE (owner_id, gid, replica)
  );
  CREATE TABLE chat_members (
    chat_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('invited','joining','active','left')),
    device TEXT,
    since_version INTEGER NOT NULL DEFAULT 0,
    last_read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, user_id),
    UNIQUE(chat_id, token)
  );
  CREATE INDEX chat_members_user ON chat_members(user_id, state);
  CREATE TABLE chat_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    name TEXT NOT NULL,
    nonce TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER,
    UNIQUE(chat_id, author, nonce),
    UNIQUE(chat_id, version)
  );
  CREATE INDEX chat_lines_page ON chat_lines(chat_id, id DESC);
  CREATE TABLE chat_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
    sender INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT,
    payload TEXT NOT NULL
  );
  `,
  // 26. Згода на отримання файлу в особистій розмові.
  `
  ALTER TABLE messages ADD COLUMN file_state TEXT;
  `,
  // 27. Епізоди належать авторові відео, історія та список «На потім» — глядачеві.
  `
  CREATE TABLE video_episodes (
    video_id INTEGER PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
    series TEXT NOT NULL,
    season INTEGER NOT NULL,
    episode INTEGER NOT NULL
  );
  CREATE INDEX episodes_series ON video_episodes(series, season, episode);
  CREATE TABLE video_viewer (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    later_at INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    watched_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, video_id)
  );
  CREATE INDEX video_later ON video_viewer(user_id, later_at);
  CREATE INDEX video_history ON video_viewer(user_id, watched_at);
  `,
  // 28. Приватні простори родин. Зображення зберігаємо окремо від відкритих альбомів.
  `
  CREATE TABLE families (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL
  );
  CREATE TABLE family_members (
    family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    active INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(family_id, user_id)
  );
  CREATE INDEX family_user ON family_members(user_id);
  CREATE TABLE family_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK(kind IN ('event','list','item','album','photo','link')),
    parent_id INTEGER REFERENCES family_entries(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    url TEXT,
    file TEXT,
    done INTEGER NOT NULL DEFAULT 0,
    starts INTEGER,
    remind_at INTEGER,
    notified INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX family_kind ON family_entries(family_id, kind);
  CREATE INDEX family_parent ON family_entries(parent_id);
  CREATE INDEX family_due ON family_entries(remind_at) WHERE notified = 0 AND remind_at IS NOT NULL;
  CREATE TRIGGER family_event_cleanup AFTER DELETE ON family_entries WHEN OLD.kind = 'event' BEGIN
    DELETE FROM notifications WHERE object_type = 'family_event' AND object_id = OLD.id;
  END;
  CREATE TRIGGER family_exit AFTER DELETE ON family_members BEGIN
    DELETE FROM notifications WHERE user_id = OLD.user_id AND
      ((object_type = 'family' AND object_id = OLD.family_id) OR (object_type = 'family_event' AND
        object_id IN (SELECT id FROM family_entries WHERE family_id = OLD.family_id)));
  END;
  `,
  // 29. Метадані альбомів і приватні добірки профілю.
  `
  ALTER TABLE audios ADD COLUMN album TEXT NOT NULL DEFAULT '';
  ALTER TABLE audios ADD COLUMN track_no INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE audio_playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL
  );
  CREATE INDEX audio_playlists_user ON audio_playlists(user_id);
  CREATE TABLE audio_playlist_items (
    playlist_id INTEGER NOT NULL REFERENCES audio_playlists(id) ON DELETE CASCADE,
    audio_id INTEGER NOT NULL REFERENCES audios(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY(playlist_id, audio_id)
  );
  CREATE INDEX audio_playlist_order ON audio_playlist_items(playlist_id, position);
  CREATE INDEX audio_playlist_track ON audio_playlist_items(audio_id);
  CREATE TABLE audio_favorites (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    audio_id INTEGER NOT NULL REFERENCES audios(id) ON DELETE CASCADE,
    UNIQUE(user_id, audio_id)
  );
  CREATE INDEX audio_favorites_track ON audio_favorites(audio_id);
  CREATE TABLE audio_history (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    audio_id INTEGER NOT NULL REFERENCES audios(id) ON DELETE CASCADE,
    played_at INTEGER NOT NULL,
    UNIQUE(user_id, audio_id)
  );
  CREATE INDEX audio_history_user ON audio_history(user_id, id);
  CREATE INDEX audio_history_track ON audio_history(audio_id);
  `,
  // 30. Учасники плейлистів і приватний стан музики між пристроями.
  `
  CREATE TABLE audio_playlist_members (
    playlist_id INTEGER NOT NULL REFERENCES audio_playlists(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(playlist_id, user_id)
  );
  CREATE INDEX audio_members_user ON audio_playlist_members(user_id);
  CREATE TRIGGER audio_unfriend AFTER DELETE ON friends BEGIN
    DELETE FROM audio_playlist_members WHERE user_id = OLD.friend_id
      AND playlist_id IN (SELECT id FROM audio_playlists WHERE user_id = OLD.user_id);
  END;
  CREATE TRIGGER audio_uninvite AFTER DELETE ON audio_playlist_members BEGIN
    DELETE FROM notifications WHERE object_type = 'playlist' AND object_id = OLD.playlist_id AND user_id = OLD.user_id;
  END;

  -- slot = ref для тексту, порожній рядок для останньої позиції профілю.
  -- Лист може надійти раніше за трек, тому зберігаємо глобальний ідентифікатор.
  CREATE TABLE audio_personal (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    ref TEXT NOT NULL,
    rev TEXT NOT NULL,
    lyrics TEXT,
    position REAL,
    duration REAL,
    playback TEXT,
    seq INTEGER,
    pending INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, slot)
  );
  CREATE INDEX audio_personal_track ON audio_personal(ref);
  CREATE TRIGGER audio_personal_cleanup AFTER DELETE ON audios BEGIN
    DELETE FROM audio_personal WHERE ref = COALESCE(OLD.gid, '@' || OLD.id);
  END;
  `,
  // 31. Черга, приватні колекції та спільні плейлисти інших вузлів.
  `
  ALTER TABLE audio_personal ADD COLUMN queue TEXT;
  ALTER TABLE audio_playlists ADD COLUMN gid TEXT;
  ALTER TABLE audio_playlists ADD COLUMN replica INTEGER REFERENCES users(id) ON DELETE CASCADE;
  ALTER TABLE audio_playlists ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
  UPDATE audio_playlists SET gid = lower(hex(randomblob(16)));
  CREATE UNIQUE INDEX audio_lists_gid ON audio_playlists(user_id, gid, IFNULL(replica, 0));
  ALTER TABLE audio_playlist_members ADD COLUMN token TEXT;
  ALTER TABLE audio_playlist_members ADD COLUMN device TEXT;
  ALTER TABLE audio_playlist_members ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE music_resume_mail (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    mail_id TEXT NOT NULL REFERENCES p2p_mail(id) ON DELETE CASCADE
  );
  CREATE TABLE music_state (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    rev TEXT NOT NULL,
    deleted INTEGER NOT NULL,
    pending INTEGER NOT NULL,
    PRIMARY KEY(user_id, key)
  );
  CREATE INDEX music_fav_key ON music_state(key);
  CREATE TABLE audio_wait (
    playlist_id INTEGER NOT NULL REFERENCES audio_playlists(id) ON DELETE CASCADE,
    gid TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, gid)
  );
  CREATE INDEX audio_wait_gid ON audio_wait(gid);
  CREATE TRIGGER audio_arrived AFTER INSERT ON audios WHEN NEW.gid IS NOT NULL BEGIN
    INSERT OR IGNORE INTO audio_favorites(user_id, audio_id)
      SELECT user_id, NEW.id FROM music_state WHERE key = NEW.gid AND deleted = 0;
    INSERT OR IGNORE INTO audio_playlist_items(playlist_id, audio_id, position)
      SELECT playlist_id, NEW.id, position FROM audio_wait WHERE gid = NEW.gid;
    DELETE FROM audio_wait WHERE gid = NEW.gid;
  END;

  CREATE TABLE playlist_ops (
    playlist_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    op TEXT NOT NULL,
    gid TEXT NOT NULL,
    PRIMARY KEY(playlist_id, user_id, seq),
    FOREIGN KEY(playlist_id, user_id) REFERENCES audio_playlist_members(playlist_id, user_id) ON DELETE CASCADE
  );
  CREATE TABLE playlist_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT,
    payload TEXT NOT NULL
  );
  CREATE TABLE playlist_closed (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    PRIMARY KEY(user_id, owner, token)
  );
  CREATE TRIGGER playlist_unfriend AFTER DELETE ON friends BEGIN
    DELETE FROM playlist_outbox WHERE sender = OLD.user_id AND recipient = OLD.friend_id;
    DELETE FROM audio_playlists WHERE replica = OLD.user_id AND user_id = OLD.friend_id;
  END;
  `,
  // 32. Приватні колекції. Видалення колекції залишає її закладки в загальному списку.
  `
  CREATE TABLE bookmark_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL
  );
  CREATE INDEX bookmark_collections_user ON bookmark_collections(user_id);
  ALTER TABLE bookmarks ADD COLUMN collection_id INTEGER REFERENCES bookmark_collections(id) ON DELETE SET NULL;
  CREATE INDEX bookmarks_collection ON bookmarks(collection_id);
  `,
  // 33. Оформлення профілю зберігається окремо від теми інтерфейсу.
  `
  ALTER TABLE profile_layout ADD COLUMN backdrop TEXT NOT NULL DEFAULT 'hills';
  ALTER TABLE profile_layout ADD COLUMN frame TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE profile_layout ADD COLUMN position INTEGER NOT NULL DEFAULT 50;
  `,
  // 34. Прогорнуті в «Новинах» пости: прочитані, хоч кнопку «Позначити прочитаним» не натискали.
  `
  CREATE TABLE news_seen (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, post_id)
  ) WITHOUT ROWID;
  CREATE INDEX news_seen_post ON news_seen(post_id);
  `,
  // 35. Папки з фото на диску. Вид папки перевіряє CHECK, а його в SQLite не змінити — таблицю перебудовано
  // (з тими самими номерами папок, тож пісні, історія перегляду й додане з диска лишаються при своїх папках).
  {
    rebuild: `
    CREATE TABLE library_folders_new (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('video', 'audio', 'photo')),
      created_at INTEGER NOT NULL,
      smb_user TEXT NOT NULL DEFAULT '',
      smb_pass TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO library_folders_new(id, name, path, kind, created_at, smb_user, smb_pass)
      SELECT id, name, path, kind, created_at, smb_user, smb_pass FROM library_folders;
    DROP TABLE library_folders;
    ALTER TABLE library_folders_new RENAME TO library_folders;
    `,
  },
  // 36. Приватні закріплення та реакції у діалогах.
  `
  CREATE TABLE message_pins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    peer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, peer_id)
  ) WITHOUT ROWID;
  CREATE INDEX message_pins_message ON message_pins(message_id);
  CREATE TABLE message_reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reaction TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id)
  ) WITHOUT ROWID;
  `,
  // 37. Особисті папки та налаштування списку розмов.
  `
  CREATE TABLE dialog_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    UNIQUE(user_id, name_key)
  );
  CREATE TABLE dialog_settings (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    peer_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    group_id INTEGER,
    folder_id INTEGER REFERENCES dialog_folders(id) ON DELETE SET NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    color TEXT,
    CHECK ((peer_id IS NULL) != (group_id IS NULL)),
    FOREIGN KEY (group_id, user_id) REFERENCES chat_members(chat_id, user_id) ON DELETE CASCADE,
    UNIQUE(user_id, peer_id),
    UNIQUE(user_id, group_id)
  );
  CREATE INDEX dialog_settings_folder ON dialog_settings(folder_id);
  CREATE TRIGGER dialog_group_left AFTER UPDATE OF state ON chat_members WHEN NEW.state = 'left'
  BEGIN
    DELETE FROM dialog_settings WHERE user_id = NEW.user_id AND group_id = NEW.chat_id;
  END;
  `,
  // 38. Вподобання коментаря зникають разом з ним, хоч би як його видалили (сам, з дописом чи з автором): номери
  // коментарів SQLite дає повторно, тож новий коментар успадкував би чужі вподобання.
  `
  DELETE FROM likes WHERE target_type = 'comment' AND target_id NOT IN (SELECT id FROM comments);
  CREATE TRIGGER IF NOT EXISTS comment_likes_cleanup AFTER DELETE ON comments BEGIN
    DELETE FROM likes WHERE target_type = 'comment' AND target_id = OLD.id;
  END;
  `,
  // 39. Подкасти: стрічки, на які підписані люди, їхні випуски, збережене на цьому пристрої й хто де зупинився.
  // AUTOINCREMENT: номер прибраного випуску не дістається іншому (він є в черзі плеєра).
  `
  CREATE TABLE IF NOT EXISTS podcasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    about TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '',
    image TEXT NOT NULL DEFAULT '',
    cover TEXT,
    etag TEXT NOT NULL DEFAULT '',
    modified TEXT NOT NULL DEFAULT '',
    checked_at INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS podcast_subs (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, podcast_id)
  );
  CREATE TABLE IF NOT EXISTS podcast_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
    guid TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    about TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT '',
    duration REAL NOT NULL DEFAULT 0,
    published_at INTEGER NOT NULL DEFAULT 0,
    file TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    UNIQUE (podcast_id, guid)
  );
  CREATE INDEX IF NOT EXISTS podcast_episodes_date ON podcast_episodes(podcast_id, published_at);
  CREATE TABLE IF NOT EXISTS podcast_saves (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    episode_id INTEGER NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, episode_id)
  );
  CREATE INDEX IF NOT EXISTS podcast_saves_episode ON podcast_saves(episode_id);
  CREATE TABLE IF NOT EXISTS podcast_progress (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    episode_id INTEGER NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
    position REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, episode_id)
  );
  CREATE INDEX IF NOT EXISTS podcast_progress_episode ON podcast_progress(episode_id);
  `,
  // 40. Один пристрій — одна людина: замість адміністраторів є власник пристрою, рівно один. Ним лишається найстарший
  // адміністратор. Якщо на сервері вже було кілька облікових записів, вони далі входять, але нового не створити.
  `
  ALTER TABLE users RENAME COLUMN is_admin TO is_owner;
  UPDATE users SET is_owner = (id IS (SELECT id FROM users WHERE is_bot = 0 AND is_remote = 0 ORDER BY is_owner DESC, id LIMIT 1));
  DELETE FROM settings WHERE key = 'registration';
  `,
];

function migrate() {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  for (let v = current; v < MIGRATIONS.length; v++) {
    // { rebuild } — перебудова таблиці, на яку посилаються інші: без зовнішніх ключів, бо інакше DROP TABLE
    // стер би разом з нею й рядки, що на неї посилаються (ON DELETE CASCADE). Вмикається поза транзакцією
    const { rebuild } = typeof MIGRATIONS[v] === 'object' ? MIGRATIONS[v] : {};
    if (rebuild) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(rebuild || MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      if (rebuild) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}
migrate();

const cache = new Map();
function stmt(sql) {
  let s = cache.get(sql);
  if (!s) {
    s = db.prepare(sql);
    cache.set(sql, s);
  }
  return s;
}
const clean = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p));

/** Короткі хелпери для запитів. */
export const q = {
  get: (sql, ...p) => stmt(sql).get(...clean(p)),
  all: (sql, ...p) => stmt(sql).all(...clean(p)),
  run: (sql, ...p) => {
    const r = stmt(sql).run(...clean(p));
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  },
  val: (sql, ...p) => {
    const row = stmt(sql).get(...clean(p));
    return row ? Object.values(row)[0] : undefined;
  },
};

let depth = 0;
/** Транзакція (підтримує вкладені виклики). */
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN');
  depth++;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    // після деяких помилок (скажімо, диск заповнено) SQLite відкочує все сам, і ROLLBACK лише сховав би справжню причину
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw e;
  } finally {
    depth--;
  }
}

export function getSetting(key, def) {
  const v = q.val('SELECT value FROM settings WHERE key = ?', key);
  return v === undefined ? def : v;
}
export function setSetting(key, value) {
  q.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}
