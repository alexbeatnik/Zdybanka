// Ядро P2P Здибанки: ключі, підписи, журнали й синхронізація між вузлами.
//
// Чистий JavaScript без залежностей: той самий файл працює в сервері на комп’ютері (Node)
// і в застосунку на телефоні (WebView). Криптографія — WebCrypto (Ed25519, X25519, HKDF, AES-GCM, SHA-256).
//
// Модель:
//  * особа — пара ключів Ed25519 (id); пристрій — своя пара (dev) і сертифікат, підписаний особою;
//  * кожен пристрій пише власний журнал: записи з seq без пропусків, кожен посилається на хеш попереднього
//    й підписаний ключем пристрою — тож журнал має лише одного автора й не має конфліктів;
//  * вузли обмінюються журналами: «що в тебе є» (heads) → «дай записи з такого-то номера» (entries);
//    журнал особи X віддається лише тим, кого X сама назвала другом у своєму журналі, — тому друг
//    може «привезти» новини спільного знайомого, а сторонній не отримає нічого;
//  * особисті повідомлення йдуть не журналом, а поштою: кожне зашифроване для пристроїв адресата
//    (у сертифікаті пристрою є його ключ X25519 — box) і підписане пристроєм відправника, тож спільний
//    друг може передати конверт, але прочитати чи підробити — ні.
// Як зберігати журнали й що з ними робити далі, вирішує той, хто викликає ядро (див. Store нижче).

import { tr } from '../i18n.js';

const subtle = globalThis.crypto.subtle;
const utf8 = new TextEncoder();

export const VERSION = 1;
export const MAX_ENTRY = 64 * 1024; // найбільший запис журналу, байт (медіа — окремо, за хешем)
export const MAX_BATCH = 200; // скільки записів віддаємо за раз

/* ---------- Кодування ---------- */

export function b64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const bytesOf = (data) => (typeof data === 'string' ? utf8.encode(data) : data);

/** Канонічний JSON: ключі за абеткою, без undefined — однаковий рядок на будь-якому вузлі. */
export function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canon(x))).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}

export async function sha256(data) {
  return new Uint8Array(await subtle.digest('SHA-256', bytesOf(data)));
}
export const sha256hex = async (data) => hex(await sha256(data));
export const sha256b64 = async (data) => b64u(await sha256(data));

export function randomHex(bytes = 16) {
  return hex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

/* ---------- Ключі й підписи ---------- */

const ALG = { name: 'Ed25519' };
const keyCache = new Map();

async function cached(kind, text, make) {
  const k = `${kind}:${text}`;
  let key = keyCache.get(k);
  if (!key) {
    key = await make();
    if (keyCache.size > 500) keyCache.clear();
    keyCache.set(k, key);
  }
  return key;
}

/** Нова пара ключів: pub — відкритий ключ (base64url, 32 байти), key — закритий (PKCS#8, base64url). */
export async function newKeys() {
  const k = await subtle.generateKey(ALG, true, ['sign', 'verify']);
  return {
    pub: b64u(new Uint8Array(await subtle.exportKey('raw', k.publicKey))),
    key: b64u(new Uint8Array(await subtle.exportKey('pkcs8', k.privateKey))),
  };
}

export const isPub = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);

export async function sign(key, data) {
  const k = await cached('s', key, () => subtle.importKey('pkcs8', unb64u(key), ALG, false, ['sign']));
  return b64u(new Uint8Array(await subtle.sign(ALG, k, bytesOf(data))));
}

export async function verify(pub, data, sig) {
  try {
    if (!isPub(pub) || typeof sig !== 'string' || sig.length > 100) return false;
    const k = await cached('v', pub, () => subtle.importKey('raw', unb64u(pub), ALG, false, ['verify']));
    return await subtle.verify(ALG, k, unb64u(sig), bytesOf(data));
  } catch {
    return false;
  }
}

const unsigned = (o) => {
  const { sig, ...rest } = o;
  return rest;
};

/* ---------- Особа й пристрої ---------- */

/** Сертифікат пристрою: особа id підтверджує, що ключ dev — її пристрій. */
export async function makeCert(identity, devPub, name = '', box = undefined) {
  const body = { t: 'ft-dev', id: identity.pub, dev: devPub, name: String(name).slice(0, 60), at: Date.now(), box };
  return { ...body, sig: await sign(identity.key, canon(body)) };
}

export async function checkCert(cert) {
  return !!cert && typeof cert === 'object' && cert.t === 'ft-dev' && isPub(cert.id) && isPub(cert.dev)
    && typeof cert.name === 'string' && cert.name.length <= 60 && Number.isFinite(cert.at)
    && (cert.box === undefined || isPub(cert.box))
    && verify(cert.id, canon(unsigned(cert)), cert.sig);
}

/** Нова особа з першим пристроєм: ключ підпису пристрою (dev) і ключ, яким йому шифрують пошту (box). */
export async function newIdentity(deviceName = '') {
  const identity = await newKeys();
  const dev = await newKeys();
  const box = await newBoxKeys();
  return { id: identity, dev, box, cert: await makeCert(identity, dev.pub, deviceName, box.pub) };
}

/* ---------- Журнал ---------- */

/** Глобальний id об’єкта, створеного записом журналу: «ключ пристрою:номер запису». */
export const gidOf = (entry) => `${entry.dev}:${entry.seq}`;
export const gidDev = (gid) => (typeof gid === 'string' && isPub(gid.slice(0, 43)) && gid[43] === ':' ? gid.slice(0, 43) : null);
export const isGid = (gid) => typeof gid === 'string' && /^[A-Za-z0-9_-]{43}:\d{1,12}(\/[a-z]{1,8})?$/.test(gid);

export const entryHash = (entry) => sha256b64(canon(entry));

/**
 * Новий запис журналу пристрою dev ({pub, key}) після голови head ({seq, hash} або null для першого).
 * Повертає { entry, hash }.
 */
export async function makeEntry(dev, head, kind, data, t = Date.now()) {
  const body = { v: VERSION, dev: dev.pub, seq: (head?.seq || 0) + 1, prev: head?.hash || '', t, k: kind, d: data };
  const entry = { ...body, sig: await sign(dev.key, canon(body)) };
  if (canon(entry).length > MAX_ENTRY) throw new Error(tr('Запис журналу завеликий'));
  return { entry, hash: await entryHash(entry) };
}

/** Перевірити запис, що має йти за головою head. Повертає текст помилки або null. */
export async function checkEntry(e, head, dev) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return tr('не запис');
  if (e.v !== VERSION) return tr('невідома версія');
  if (dev && e.dev !== dev) return tr('чужий журнал');
  if (!isPub(e.dev)) return tr('немає ключа пристрою');
  if (!Number.isInteger(e.seq) || e.seq !== (head?.seq || 0) + 1) return tr('пропуск у журналі');
  if (e.prev !== (head?.hash || '')) return tr('розрив ланцюжка');
  if (!Number.isFinite(e.t) || typeof e.k !== 'string' || !/^[a-z_]{1,32}$/.test(e.k)) return tr('зіпсований запис');
  if (!e.d || typeof e.d !== 'object' || Array.isArray(e.d)) return tr('зіпсований запис');
  if (canon(e).length > MAX_ENTRY) return tr('завеликий запис');
  if (!(await verify(e.dev, canon(unsigned(e)), e.sig))) return tr('підпис не сходиться');
  return null;
}

/* ---------- Запити між вузлами ---------- */

// Кожен запит підписує пристрій, що питає: метод, шлях, вузол-адресат, час і хеш тіла.
// Адресат перевіряє сертифікат і підпис і так дізнається, яка особа питає.
export const MAX_SKEW = 10 * 60 * 1000;

// t — час за годинником адресата (свій плюс різниця між годинниками, див. hello): інакше пристрій, у якого
// годинник поспішає чи відстає більше ніж на MAX_SKEW, не міг би говорити ні з ким
export async function signRequest(me, { method = 'POST', path, body = '', aud, t = Date.now() }) {
  const line = [method.toUpperCase(), path, aud, t, await sha256b64(body)].join('\n');
  return {
    'x-ft-cert': b64u(utf8.encode(JSON.stringify(me.cert))),
    'x-ft-time': String(t),
    'x-ft-sig': await sign(me.dev.key, line),
  };
}

/** Перевірити підписаний запит. Повертає { id, dev, cert } або null. */
export async function checkRequest(headers, { method = 'POST', path, body = '', aud, now = Date.now() }) {
  try {
    const h = (n) => (typeof headers.get === 'function' ? headers.get(n) : headers[n]);
    const t = Number(h('x-ft-time'));
    if (!Number.isFinite(t) || Math.abs(now - t) > MAX_SKEW) return null;
    const raw = h('x-ft-cert');
    if (!raw || raw.length > 2000) return null;
    const cert = JSON.parse(new TextDecoder().decode(unb64u(raw)));
    if (!(await checkCert(cert))) return null;
    const line = [method.toUpperCase(), path, aud, t, await sha256b64(body)].join('\n');
    if (!(await verify(cert.dev, line, h('x-ft-sig')))) return null;
    return { id: cert.id, dev: cert.dev, cert };
  } catch {
    return null;
  }
}

/* ---------- Знайомство ---------- */

// Хто просить дружби, спершу надсилає лише хеш свого випадкового числа (commit), адресат відповідає своїм
// числом, і тільки тоді перший відкриває своє. Код з обох чисел і обох ключів однаковий у двох людей,
// а підібрати ключі під потрібний код посередник не встигне: свої числа сторони обирають наосліп.
export const pairCommit = (na) => sha256b64(`ft-pair-commit|${na}`);

const sixDigits = (h) => String((((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0) % 1000000).padStart(6, '0');

export async function pairCode(fromId, toId, na, nb) {
  return sixDigits(await sha256(`ft-pair|${fromId}|${toId}|${na}|${nb}`));
}

/* ---------- Свій новий пристрій ---------- */

// Новий пристрій (поки з тимчасовою особою) просить старий: «я теж твій». Так само, як у знайомстві: новий спершу
// надсилає хеш свого числа, старий відповідає своїм, новий відкриває своє. Код залежить від особи й від ключів
// нового пристрою (підпису й пошти) — підмінити їх посередник не зможе, бо коди на двох екранах не зійдуться.
// Людина порівнює коди й підтверджує на старому; той віддає ключ особи, зашифрований для ключа box нового пристрою.
export const linkCommit = (n) => sha256b64(`ft-link-commit|${n}`);

export async function linkCode(personId, cert, nNew, nOld) {
  return sixDigits(await sha256(`ft-link|${personId}|${cert.dev}|${cert.box}|${nNew}|${nOld}`));
}

/* ---------- Синхронізація ---------- */

/**
 * Store — сховище журналів, яке дає той, хто викликає ядро. Методи можуть бути синхронними чи async:
 *   journals()                        → [{ dev, id, cert, seq, hash }] — усі журнали, які є на вузлі
 *   journal(dev)                      → { dev, id, cert, seq, hash } | null
 *   range(dev, from, limit)           → записи журналу dev з номера from
 *   append({ dev, id, cert }, entries, head) — зберегти перевірені записи; head — нова голова { seq, hash }
 *   canRead(reader, owner)            → чи можна особі reader читати журнали особи owner
 *   wants(owner)                      → чи потрібні нам журнали особи owner
 *   setCert(dev, cert)                — (необов’язково) замінити сертифікат відомого журналу новішим
 *   limit(dev, id)                    — (необов’язково) до якого запису приймати журнал dev особи id (null — без меж):
 *                                       особа прибрала цей свій пристрій, і що він писав далі, не приймаємо
 */

/** Що з наших журналів можна показати особі reader. */
export async function heads(store, reader) {
  const out = [];
  for (const j of await store.journals()) {
    if (j.seq > 0 && (await store.canRead(reader, j.id))) out.push({ dev: j.dev, id: j.id, cert: j.cert, seq: j.seq });
  }
  return out;
}

/** Записи журналу dev з номера from для особи reader; null — такого журналу немає або його не можна. */
export async function entriesFor(store, reader, dev, from, limit = MAX_BATCH) {
  const j = await store.journal(dev);
  if (!j || !(await store.canRead(reader, j.id))) return null;
  return store.range(dev, Math.max(1, Number(from) || 1), Math.min(Math.max(1, Number(limit) || MAX_BATCH), MAX_BATCH));
}

/**
 * Забрати в сусіда все нове. call(path, body) — підписаний запит до сусіда, повертає розібраний JSON.
 * Повертає { entries: кількість нових записів, journals: [dev, …] з новими записами, errors: […] }.
 */
export async function pull(store, call) {
  const res = await call('/p2p/heads', {});
  const list = Array.isArray(res?.journals) ? res.journals : [];
  const out = { entries: 0, journals: [], errors: [] };
  for (const h of list) {
    if (!h || !isPub(h.dev) || !isPub(h.id) || !Number.isInteger(h.seq)) continue;
    if (!(await store.wants(h.id))) continue;
    const local = await store.journal(h.dev);
    // пристрій перевипустив сертифікат (наприклад, отримав ключ для пошти) — беремо новіший
    if (local && local.id === h.id && h.cert && h.cert.at > (local.cert?.at || 0) && store.setCert
      && h.cert.dev === h.dev && h.cert.id === h.id && (await checkCert(h.cert))) {
      await store.setCert(h.dev, h.cert);
      local.cert = h.cert;
    }
    let head = local && local.seq ? { seq: local.seq, hash: local.hash } : null;
    const max = store.limit ? await store.limit(h.dev, h.id) : null;
    const top = max === null || max === undefined ? h.seq : Math.min(h.seq, max);
    if ((head?.seq || 0) >= top) continue;
    const cert = local?.cert || h.cert;
    if (!local && !(cert && cert.dev === h.dev && cert.id === h.id && (await checkCert(cert)))) {
      out.errors.push(tr`${h.dev}: сертифікат не сходиться`);
      continue;
    }
    if (local && local.id !== h.id) continue;
    let got = 0;
    while ((head?.seq || 0) < top) {
      const r = await call('/p2p/entries', { dev: h.dev, from: (head?.seq || 0) + 1 });
      const batch = Array.isArray(r?.entries) ? r.entries : [];
      if (!batch.length) break;
      const ok = [];
      let cur = head;
      for (const e of batch) {
        if ((cur?.seq || 0) >= top) break;
        const err = await checkEntry(e, cur, h.dev);
        if (err) {
          out.errors.push(`${h.dev}#${e?.seq}: ${err}`);
          break;
        }
        ok.push(e);
        cur = { seq: e.seq, hash: await entryHash(e) };
      }
      if (!ok.length) break;
      await store.append({ dev: h.dev, id: h.id, cert }, ok, cur);
      got += ok.length;
      head = cur;
      if (ok.length < batch.length) break;
    }
    if (got) {
      out.entries += got;
      out.journals.push(h.dev);
    }
  }
  return out;
}

/* ---------- Пошта: особисті повідомлення ---------- */

// Конверт: { v, t: 'ft-mail', id, k, from, to, dev, at, …, sig, cert }.
//  * k: 'msg' — повідомлення; 'recv' / 'read' — «доставлено» / «прочитано» для { ids };
//    'sync' — між своїми пристроями (from = to): повідомлення, які пристрій надіслав чи отримав, і їхній стан;
//    'link' — ключ особи для свого нового пристрою;
//  * from / to — ключі осіб, dev — пристрій відправника, cert — його сертифікат (до підпису не входить);
//  * для 'msg': вміст шифрує випадковий ключ K (AES-GCM), а K — для кожного пристрою адресата окремо:
//    X25519(одноразовий ключ epk, box пристрою) → HKDF-SHA256 → AES-GCM. keys = { <dev адресата>: iv‖K }.
// Хто передає конверт, бачить лише від кого, кому й коли — але не текст.

export const MAX_MAIL = 8 * 1024 * 1024;
export const MAIL_KINDS = ['msg', 'recv', 'read', 'sync', 'link', 'group', 'offer', 'accepted', 'declined'];
const XALG = { name: 'X25519' };
const AES = { name: 'AES-GCM', length: 256 };

export const isMailId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id);

export function randomId(bytes = 16) {
  return b64u(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function newBoxKeys() {
  const k = await subtle.generateKey(XALG, true, ['deriveBits']);
  return {
    pub: b64u(new Uint8Array(await subtle.exportKey('raw', k.publicKey))),
    key: b64u(new Uint8Array(await subtle.exportKey('pkcs8', k.privateKey))),
  };
}

/** Ключ AES-GCM зі спільного секрету X25519 для конверта id і пристрою dev. */
async function wrapKey(priv, theirPub, epk, id, dev) {
  const pub = await subtle.importKey('raw', unb64u(theirPub), XALG, false, []);
  const bits = await subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256);
  const base = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(epk), info: utf8.encode(`ft-mail|${id}|${dev}`) }, base, AES, false, ['encrypt', 'decrypt']);
}

const mailAad = (env) => utf8.encode(`ft-mail|${env.id}|${env.from}|${env.to}`);

const unsignedMail = (o) => {
  const { sig, cert, ...rest } = o;
  return rest;
};

/** Підписати конверт пристроєм me ({ id, dev, cert }). data — поля конверта, крім службових. */
export async function signMail(me, { k, id = randomId(), to, at = Date.now(), ...data }) {
  for (const key of Object.keys(data)) if (data[key] === undefined) delete data[key];
  const body = { ...data, v: VERSION, t: 'ft-mail', id, k, from: me.id.pub, to, dev: me.dev.pub, at };
  const env = { ...body, sig: await sign(me.dev.key, canon(body)), cert: me.cert };
  if (canon(env).length > MAX_MAIL) throw new Error(tr('Повідомлення завелике'));
  return env;
}

/** Перевірити конверт: будова, сертифікат пристрою відправника й підпис. */
export async function checkMail(env) {
  try {
    if (!env || typeof env !== 'object' || Array.isArray(env)) return false;
    if (env.v !== VERSION || env.t !== 'ft-mail' || !isMailId(env.id) || typeof env.k !== 'string' || !/^[a-z]{1,16}$/.test(env.k)) return false;
    if (!isPub(env.from) || !isPub(env.to) || !isPub(env.dev) || !Number.isFinite(env.at)) return false;
    const c = env.cert;
    if (!c || c.id !== env.from || c.dev !== env.dev || !(await checkCert(c))) return false;
    if (canon(env).length > MAX_MAIL) return false;
    if ((env.k === 'recv' || env.k === 'read') && !(Array.isArray(env.ids) && env.ids.length <= 1000 && env.ids.every(isMailId))) return false;
    if (env.blobs !== undefined && !isMailBlobs(env.blobs)) return false;
    return await verify(env.dev, canon(unsignedMail(env)), env.sig);
  } catch {
    return false;
  }
}

/** Файли листа: [{ hash (sha256 зашифрованого файлу), size }] — їх забирають окремо за хешем. */
export const MAIL_BLOBS = 4;
const isMailBlobs = (list) => Array.isArray(list) && list.length <= MAIL_BLOBS
  && list.every((b) => b && typeof b === 'object' && typeof b.hash === 'string' && /^[0-9a-f]{64}$/.test(b.hash) && Number.isSafeInteger(b.size) && b.size > 28);

/**
 * Зашифрувати повідомлення content (будь-який JSON) для пристроїв адресата.
 * devices — їхні сертифікати; ті, що без ключа box, пропускаються.
 * blobs — великі файли, зашифровані окремо (ключ кожного — в content): їхні хеші видно тим, хто везе лист.
 * k — вид конверта: 'msg', а між своїми пристроями — 'sync' чи 'link'.
 */
export async function sealMessage(me, { id = randomId(), to, devices, content, at = Date.now(), blobs, k = 'msg' }) {
  const targets = (devices || []).filter((c) => c && c.id === to && isPub(c.dev) && isPub(c.box));
  if (!targets.length) throw new Error(tr('У пристроїв адресата немає ключа для пошти'));
  const eph = await subtle.generateKey(XALG, false, ['deriveBits']);
  const epk = b64u(new Uint8Array(await subtle.exportKey('raw', eph.publicKey)));
  const K = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const keys = {};
  for (const c of targets) {
    const kk = await wrapKey(eph.privateKey, c.box, epk, id, c.dev);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, kk, K));
    keys[c.dev] = b64u(new Uint8Array([...iv, ...ct]));
  }
  const ck = await subtle.importKey('raw', K, AES, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: mailAad({ id, from: me.id.pub, to }) }, ck, utf8.encode(JSON.stringify(content))));
  return signMail(me, { k, id, to, at, epk, keys, iv: b64u(iv), ct: b64u(ct), blobs });
}

/** Розшифрувати повідомлення ключем box ({ key }) пристрою dev. null — не для цього пристрою чи зіпсоване. */
export async function openMessage(env, dev, boxKey) {
  try {
    const wrapped = env?.keys?.[dev];
    if (typeof wrapped !== 'string' || !isPub(env.epk) || typeof env.iv !== 'string' || typeof env.ct !== 'string') return null;
    const priv = await cached('x', boxKey, () => subtle.importKey('pkcs8', unb64u(boxKey), XALG, false, ['deriveBits']));
    const kk = await wrapKey(priv, env.epk, env.epk, env.id, dev);
    const w = unb64u(wrapped);
    const K = await subtle.decrypt({ name: 'AES-GCM', iv: w.slice(0, 12) }, kk, w.slice(12));
    const ck = await subtle.importKey('raw', K, AES, false, ['decrypt']);
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(env.iv), additionalData: mailAad(env) }, ck, unb64u(env.ct));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}
