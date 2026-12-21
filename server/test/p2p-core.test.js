// Ядро P2P (web/js/p2p/core.js) без сервера: ключі, журнали, підписані запити, код знайомства
// синхронізація між вузлами, кожен з яких тримає журнали в пам’яті, і зашифрована пошта.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  newIdentity, makeCert, checkCert, makeEntry, checkEntry, entryHash, canon, signRequest, checkRequest, pairCommit, pairCode,
  randomHex, heads, entriesFor, pull, gidOf, gidDev, isGid, b64u, unb64u,
  newBoxKeys, sealMessage, openMessage, signMail, checkMail, randomId, isMailId, linkCommit, linkCode,
} from '../../web/js/p2p/core.js';

/** Вузол у пам’яті: журнали + хто кого назвав другом. */
function memNode() {
  const journals = new Map(); // dev → { dev, id, cert, seq, hash, entries: [] }
  const friends = new Map(); // id → Set(id)
  const node = {
    journals: () => [...journals.values()],
    journal: (dev) => journals.get(dev) || null,
    range: (dev, from, limit) => (journals.get(dev)?.entries || []).filter((e) => e.seq >= from).slice(0, limit),
    append(j, entries, head) {
      const cur = journals.get(j.dev) || { ...j, seq: 0, hash: '', entries: [] };
      cur.entries.push(...entries);
      Object.assign(cur, head);
      journals.set(j.dev, cur);
      for (const e of entries) {
        if (e.k === 'friend') (friends.get(j.id) || friends.set(j.id, new Set()).get(j.id)).add(e.d.id);
        if (e.k === 'unfriend') friends.get(j.id)?.delete(e.d.id);
      }
    },
    canRead: (reader, owner) => reader === owner || !!friends.get(owner)?.has(reader),
    wanted: new Set(),
    wants: (owner) => node.wanted.has(owner),
  };
  return node;
}

/** Записати в журнал особи me на її вузлі. */
async function write(node, me, kind, data) {
  const j = node.journal(me.dev.pub);
  const { entry, hash } = await makeEntry(me.dev, j && j.seq ? { seq: j.seq, hash: j.hash } : null, kind, data);
  node.append({ dev: me.dev.pub, id: me.id.pub, cert: me.cert }, [entry], { seq: entry.seq, hash });
  return entry;
}

/** call() від імені особи reader до вузла node — без мережі, але з тим самим підписом і перевіркою. */
function caller(node, reader, aud = 'node') {
  return async (path, body) => {
    const text = JSON.stringify(body);
    const headers = await signRequest(reader, { path, body: text, aud });
    const who = await checkRequest(headers, { path, body: text, aud });
    assert.ok(who, 'підпис запиту має сходитися');
    if (path === '/p2p/heads') return { journals: await heads(node, who.id) };
    if (path === '/p2p/entries') return { entries: (await entriesFor(node, who.id, body.dev, body.from)) || [] };
    throw new Error(path);
  };
}

test('кодування, канонічний JSON і глобальні id', async () => {
  const bytes = Uint8Array.from({ length: 50 }, (_, i) => i * 5);
  for (let n = 0; n < 50; n++) assert.deepEqual(unb64u(b64u(bytes.slice(0, n))), bytes.slice(0, n));
  assert.equal(canon({ b: 1, a: [1, { d: 'х', c: null }], u: undefined }), '{"a":[1,{"c":null,"d":"х"}],"b":1}');
  const me = await newIdentity('Ноутбук');
  const { entry } = await makeEntry(me.dev, null, 'post', { text: 'привіт' });
  assert.equal(gidOf(entry), `${me.dev.pub}:1`);
  assert.equal(gidDev(gidOf(entry)), me.dev.pub);
  assert.ok(isGid(gidOf(entry)) && isGid(`${gidOf(entry)}/p`));
  assert.ok(!isGid('abc:1') && !isGid(`${gidOf(entry)}/../x`));
  assert.equal(randomHex(8).length, 16);
});

test('сертифікат пристрою підтверджує особа, підробку видно', async () => {
  const me = await newIdentity('Ноутбук Олексія');
  assert.equal(me.cert.id, me.id.pub);
  assert.ok(await checkCert(me.cert));
  assert.ok(!(await checkCert({ ...me.cert, name: 'Інший' })));
  const stranger = await newIdentity();
  // хтось інший не може видати свій пристрій за пристрій цієї особи
  const fake = await makeCert(stranger.id, stranger.dev.pub);
  assert.ok(!(await checkCert({ ...fake, id: me.id.pub })));
  // друга особа (телефон тієї ж людини) — інший пристрій, той самий id
  const phone = await newIdentity();
  const cert = await makeCert(me.id, phone.dev.pub, 'Телефон');
  assert.ok((await checkCert(cert)) && cert.id === me.id.pub);
});

test('журнал: ланцюжок, підпис, пропуски й підробки', async () => {
  const me = await newIdentity();
  const a = await makeEntry(me.dev, null, 'post', { text: 'один' });
  const b = await makeEntry(me.dev, { seq: 1, hash: a.hash }, 'post', { text: 'два' });
  assert.equal(await checkEntry(a.entry, null), null);
  assert.equal(await checkEntry(b.entry, { seq: 1, hash: a.hash }), null);
  assert.equal(a.hash, await entryHash(a.entry));
  assert.match(await checkEntry(b.entry, null), /пропуск/);
  assert.match(await checkEntry(b.entry, { seq: 1, hash: 'інший' }), /розрив/);
  assert.match(await checkEntry({ ...b.entry, d: { text: 'підмінено' } }, { seq: 1, hash: a.hash }), /підпис/);
  assert.match(await checkEntry(a.entry, null, (await newIdentity()).dev.pub), /чужий/);
  await assert.rejects(makeEntry(me.dev, null, 'post', { text: 'x'.repeat(70000) }), /завеликий/);
});

test('підписаний запит: хто питає, і що підробити його не можна', async () => {
  const me = await newIdentity();
  const req = { path: '/p2p/heads', body: '{"a":1}', aud: 'вузол-1' };
  const h = await signRequest(me, req);
  const who = await checkRequest(h, req);
  assert.equal(who.id, me.id.pub);
  assert.equal(who.dev, me.dev.pub);
  assert.equal(await checkRequest(h, { ...req, body: '{"a":2}' }), null);
  assert.equal(await checkRequest(h, { ...req, aud: 'вузол-2' }), null, 'запит для одного вузла не можна повторити на іншому');
  assert.equal(await checkRequest(h, { ...req, path: '/p2p/entries' }), null);
  assert.equal(await checkRequest(h, { ...req, now: Date.now() + 11 * 60 * 1000 }), null, 'старий запит не приймається');
  assert.equal(await checkRequest({ ...h, 'x-ft-cert': 'сміття' }, req), null);
  // Headers з fetch теж підходять
  assert.equal((await checkRequest(new Headers(h), req)).id, me.id.pub);
});

test('код знайомства однаковий в обох і залежить від усього', async () => {
  const a = (await newIdentity()).id.pub;
  const b = (await newIdentity()).id.pub;
  const na = randomHex();
  const nb = randomHex();
  const code = await pairCode(a, b, na, nb);
  assert.match(code, /^\d{6}$/);
  assert.equal(code, await pairCode(a, b, na, nb));
  assert.notEqual(await pairCommit(na), await pairCommit(randomHex()));
  const other = new Set([await pairCode(a, b, na, randomHex()), await pairCode(b, a, na, nb), await pairCode(a, b, randomHex(), nb)]);
  assert.ok(!other.has(code));
});

test('свій новий пристрій: код залежить від його ключів, ключ особи може відкрити лише він', async () => {
  const anna = await newIdentity('Ноутбук Анни');
  const fresh = await newIdentity('Комп’ютер'); // поки з тимчасовою особою
  const [nNew, nOld] = [randomHex(), randomHex()];
  const code = await linkCode(anna.id.pub, fresh.cert, nNew, nOld);
  assert.match(code, /^\d{6}$/);
  assert.equal(code, await linkCode(anna.id.pub, fresh.cert, nNew, nOld));
  assert.notEqual(await linkCommit(nNew), await linkCommit(nOld));
  // посередник підставив свій ключ для пошти чи пристрій — код інший
  const mitm = await newIdentity();
  const other = new Set([
    await linkCode(anna.id.pub, { ...fresh.cert, box: mitm.box.pub }, nNew, nOld),
    await linkCode(anna.id.pub, { ...fresh.cert, dev: mitm.dev.pub }, nNew, nOld),
    await linkCode(mitm.id.pub, fresh.cert, nNew, nOld),
    await linkCode(anna.id.pub, fresh.cert, randomHex(), nOld),
  ]);
  assert.ok(!other.has(code));

  // старий пристрій запечатує ключ особи для ключа box нового (лист k = 'link')
  const me = { id: anna.id, dev: anna.dev, cert: anna.cert };
  const env = await sealMessage(me, { to: fresh.id.pub, devices: [fresh.cert], k: 'link', content: { t: 'ft-link', id: anna.id, code } });
  assert.equal(env.k, 'link');
  assert.ok(await checkMail(env));
  const got = await openMessage(env, fresh.dev.pub, fresh.box.key);
  assert.deepEqual(got.id, anna.id);
  assert.equal(await openMessage(env, mitm.dev.pub, mitm.box.key), null, 'чужий пристрій не відкриє');
  // між своїми пристроями — лист k = 'sync' від особи самій собі
  const sync = await sealMessage(me, { to: anna.id.pub, devices: [{ ...fresh.cert, id: anna.id.pub }], k: 'sync', content: { items: [] } });
  assert.equal(sync.from, sync.to);
  assert.deepEqual(await openMessage(sync, fresh.dev.pub, fresh.box.key), { items: [] });
});

test('синхронізація: друг отримує новини, сторонній — нічого', async () => {
  const anna = await newIdentity('Ноутбук Анни');
  const bohdan = await newIdentity('Ноутбук Богдана');
  const stranger = await newIdentity();
  const annaNode = memNode();
  const bohdanNode = memNode();

  await write(annaNode, anna, 'profile', { first_name: 'Анна' });
  await write(annaNode, anna, 'friend', { id: bohdan.id.pub });
  for (let i = 0; i < 450; i++) await write(annaNode, anna, 'post', { text: `запис ${i}` });

  bohdanNode.wanted.add(anna.id.pub);
  const got = await pull(bohdanNode, caller(annaNode, bohdan));
  assert.equal(got.entries, 452, 'усе, кількома порціями');
  assert.deepEqual(got.errors, []);
  assert.equal(bohdanNode.journal(anna.dev.pub).seq, 452);
  assert.equal(bohdanNode.journal(anna.dev.pub).hash, annaNode.journal(anna.dev.pub).hash);

  // повторно — нічого нового
  assert.equal((await pull(bohdanNode, caller(annaNode, bohdan))).entries, 0);
  await write(annaNode, anna, 'post', { text: 'ще один' });
  assert.equal((await pull(bohdanNode, caller(annaNode, bohdan))).entries, 1);

  // сторонній бачить порожньо, навіть якщо хоче
  const strangerNode = memNode();
  strangerNode.wanted.add(anna.id.pub);
  assert.equal((await pull(strangerNode, caller(annaNode, stranger))).entries, 0);
  assert.equal(await entriesFor(annaNode, stranger.id.pub, anna.dev.pub, 1), null);

  // чужі журнали, які нам не потрібні, не беремо
  const quiet = memNode();
  assert.equal((await pull(quiet, caller(annaNode, bohdan))).entries, 0);
});

test('прибраний пристрій: його журнал приймаємо лише до запису, на якому його прибрали', async () => {
  const anna = await newIdentity('Ноутбук Анни');
  const bohdan = await newIdentity();
  const annaNode = memNode();
  await write(annaNode, anna, 'friend', { id: bohdan.id.pub });
  for (let i = 0; i < 300; i++) await write(annaNode, anna, 'post', { text: `запис ${i}` });

  // Анна прибрала цей пристрій, коли від нього було 250 записів: решта 51 написана вже після
  const bohdanNode = memNode();
  bohdanNode.wanted.add(anna.id.pub);
  bohdanNode.limit = (dev, id) => (dev === anna.dev.pub && id === anna.id.pub ? 250 : null);
  const got = await pull(bohdanNode, caller(annaNode, bohdan));
  assert.equal(got.entries, 250, 'лише до межі, хоч записи йдуть порціями по 200');
  assert.deepEqual(got.errors, []);
  assert.equal(bohdanNode.journal(anna.dev.pub).seq, 250);
  assert.equal(bohdanNode.journal(anna.dev.pub).entries.at(-1).d.text, 'запис 248');
  // далі — нічого, скільки б він не писав
  await write(annaNode, anna, 'post', { text: 'після прибирання' });
  assert.equal((await pull(bohdanNode, caller(annaNode, bohdan))).entries, 0);
});

test('друг привозить новини спільного знайомого, а розірвана дружба закриває доступ', async () => {
  const anna = await newIdentity();
  const bohdan = await newIdentity();
  const vira = await newIdentity();
  const annaNode = memNode();
  const bohdanNode = memNode();
  const viraNode = memNode();
  await write(annaNode, anna, 'friend', { id: bohdan.id.pub });
  await write(annaNode, anna, 'friend', { id: vira.id.pub });
  await write(annaNode, anna, 'post', { text: 'для друзів' });

  // Богдан зустрівся з Анною, потім з Вірою — Анну Віра не бачила
  bohdanNode.wanted.add(anna.id.pub);
  viraNode.wanted.add(anna.id.pub);
  await pull(bohdanNode, caller(annaNode, bohdan));
  const got = await pull(viraNode, caller(bohdanNode, vira));
  assert.equal(got.entries, 3);
  assert.equal(viraNode.journal(anna.dev.pub).entries[2].d.text, 'для друзів');

  // Анна прибрала Віру з друзів — Богдан після нової зустрічі з Анною більше не віддає її журнал Вірі
  await write(annaNode, anna, 'unfriend', { id: vira.id.pub });
  await write(annaNode, anna, 'post', { text: 'вже не для Віри' });
  await pull(bohdanNode, caller(annaNode, bohdan));
  assert.equal((await pull(viraNode, caller(bohdanNode, vira))).entries, 0);
  assert.equal(viraNode.journal(anna.dev.pub).seq, 3);
});

test('підмінений запис посередника не приймається', async () => {
  const anna = await newIdentity();
  const bohdan = await newIdentity();
  const annaNode = memNode();
  await write(annaNode, anna, 'friend', { id: bohdan.id.pub });
  await write(annaNode, anna, 'post', { text: 'справжній' });
  await write(annaNode, anna, 'post', { text: 'теж справжній' });
  // посередник віддає журнал, де другий запис змінено
  const liar = memNode();
  const entries = annaNode.journal(anna.dev.pub).entries.map((e) => structuredClone(e));
  entries[1].d.text = 'підробка';
  liar.append({ dev: anna.dev.pub, id: anna.id.pub, cert: anna.cert }, entries, { seq: 3, hash: 'x' });
  const node = memNode();
  node.wanted.add(anna.id.pub);
  const got = await pull(node, caller(liar, bohdan));
  assert.equal(got.entries, 1, 'лише те, що до підробки');
  assert.match(got.errors[0], /підпис/);
  // а від чесного вузла — решта
  assert.equal((await pull(node, caller(annaNode, bohdan))).entries, 2);
  assert.equal(node.journal(anna.dev.pub).entries[1].d.text, 'справжній');
});

test('чужий сертифікат у списку журналів не приймається', async () => {
  const anna = await newIdentity();
  const bohdan = await newIdentity();
  const annaNode = memNode();
  await write(annaNode, anna, 'friend', { id: bohdan.id.pub });
  // посередник видає журнал Анни за журнал іншої особи
  const evil = await newIdentity();
  const call = async (path, body) => {
    const r = await caller(annaNode, bohdan)(path, body);
    if (path === '/p2p/heads') r.journals = r.journals.map((j) => ({ ...j, id: evil.id.pub }));
    return r;
  };
  const node = memNode();
  node.wanted.add(evil.id.pub);
  const got = await pull(node, call);
  assert.equal(got.entries, 0);
  assert.match(got.errors[0], /сертифікат/);
  assert.ok(await checkCert(await makeCert(anna.id, anna.dev.pub)));
});

test('пошта: прочитати може лише пристрій адресата, передати — будь-хто, підробити — ніхто', async () => {
  const anna = await newIdentity('Ноутбук Анни');
  const bohdan = await newIdentity('Ноутбук Богдана');
  // другий пристрій Богдана: свій ключ підпису й свій ключ для пошти, сертифікат від тієї ж особи
  const phone = { dev: await newDevKeys(), box: await newBoxKeys() };
  phone.cert = await makeCert(bohdan.id, phone.dev.pub, 'Телефон Богдана', phone.box.pub);
  assert.ok(await checkCert(phone.cert));

  const text = 'Привіт! Зустрінемось у суботу? 🙂';
  const env = await sealMessage(anna, { to: bohdan.id.pub, devices: [bohdan.cert, phone.cert, anna.cert], content: { text } });
  assert.ok(isMailId(env.id));
  assert.ok(await checkMail(env));
  assert.deepEqual(Object.keys(env.keys).sort(), [bohdan.dev.pub, phone.dev.pub].sort(), 'лише пристрої адресата');
  assert.ok(!JSON.stringify(env).includes('Привіт'), 'текст у конверті не видно');
  assert.deepEqual(await openMessage(env, bohdan.dev.pub, bohdan.box.key), { text });
  assert.deepEqual(await openMessage(env, phone.dev.pub, phone.box.key), { text });
  assert.equal(await openMessage(env, anna.dev.pub, anna.box.key), null, 'відправник свого конверта не відкриє');
  assert.equal(await openMessage(env, bohdan.dev.pub, phone.box.key), null, 'чужий ключ не підходить');

  // посередник міняє будь-що — підпис не сходиться; переадресувати теж не можна
  for (const patch of [{ ct: b64u(unb64u(env.ct).map((b, i) => (i === 3 ? b ^ 1 : b))) }, { to: anna.id.pub }, { at: env.at + 1 }, { keys: {} }]) {
    assert.equal(await checkMail({ ...env, ...patch }), false, JSON.stringify(Object.keys(patch)));
  }
  // і підмінити відправника чужим сертифікатом
  assert.equal(await checkMail({ ...env, cert: bohdan.cert }), false);
  // навіть якщо пересилити конверт своїм підписом, розшифрований вміст прив’язаний до from і to
  const forged = await signMail(bohdan, { k: 'msg', id: env.id, to: env.to, epk: env.epk, keys: env.keys, iv: env.iv, ct: env.ct });
  assert.ok(await checkMail(forged));
  assert.equal(await openMessage(forged, phone.dev.pub, phone.box.key), null);

  // без ключа для пошти зашифрувати нема для кого
  const old = await makeCert(bohdan.id, bohdan.dev.pub, 'Старий');
  await assert.rejects(sealMessage(anna, { to: bohdan.id.pub, devices: [old], content: { text } }));

  // «доставлено» / «прочитано» — підписані, без шифрування
  const recv = await signMail(bohdan, { k: 'read', to: anna.id.pub, ids: [env.id] });
  assert.ok(await checkMail(recv));
  assert.equal(await checkMail({ ...recv, ids: [env.id, randomId()] }), false);
  assert.equal(await checkMail(await signMail(bohdan, { k: 'read', to: anna.id.pub, ids: ['коротко'] })), false);

  // великий файл іде окремо: його хеш і розмір — у підписаному конверті, ключ — у зашифрованому вмісті
  const hash = 'ab'.repeat(32);
  const withFile = await sealMessage(anna, {
    to: bohdan.id.pub, devices: [bohdan.cert], content: { text: '', file: { kind: 'video', hash, key: 'k' } }, blobs: [{ hash, size: 5000 }],
  });
  assert.ok(await checkMail(withFile));
  assert.deepEqual(withFile.blobs, [{ hash, size: 5000 }]);
  assert.equal((await openMessage(withFile, bohdan.dev.pub, bohdan.box.key)).file.hash, hash);
  assert.ok(!JSON.stringify(withFile).includes('"key":"k"'), 'ключ файлу — лише всередині');
  assert.equal(await checkMail({ ...withFile, blobs: [{ hash: 'cd'.repeat(32), size: 5000 }] }), false, 'підмінений файл видно');
  assert.equal(await checkMail({ ...withFile, blobs: [{ hash, size: 5001 }] }), false);
  assert.equal(await checkMail({ ...withFile, blobs: undefined }), false);
  for (const blobs of [[{ hash: 'не хеш', size: 5000 }], [{ hash, size: 0 }], Array(5).fill({ hash, size: 5000 }), {}]) {
    const bad = await signMail(anna, { k: 'msg', to: bohdan.id.pub, blobs });
    assert.equal(await checkMail(bad), false, JSON.stringify(blobs));
  }
});

test('новіший сертифікат пристрою (з ключем для пошти) замінює старий у друзів', async () => {
  const a = memNode();
  const b = memNode();
  b.setCert = (dev, cert) => { b.journal(dev).cert = cert; };
  const anna = await newIdentity('Ноутбук Анни');
  const bohdan = await newIdentity('Ноутбук Богдана');
  const oldCert = await makeCert(anna.id, anna.dev.pub, 'Ноутбук Анни');
  const annaOld = { ...anna, cert: oldCert };
  await write(a, annaOld, 'friend', { id: bohdan.id.pub });
  b.wanted.add(anna.id.pub);
  await pull(b, caller(a, bohdan));
  assert.equal(b.journal(anna.dev.pub).cert.box, undefined);

  // Анна перевипустила сертифікат; нових записів немає, а сертифікат однаково оновлюється
  await new Promise((r) => setTimeout(r, 5));
  const fresh = await makeCert(anna.id, anna.dev.pub, 'Ноутбук Анни', anna.box.pub);
  a.journal(anna.dev.pub).cert = fresh;
  await pull(b, caller(a, bohdan));
  assert.equal(b.journal(anna.dev.pub).cert.box, anna.box.pub);

  // підроблений «новіший» сертифікат не приймається
  const fake = { ...fresh, at: fresh.at + 1000, box: bohdan.box.pub };
  a.journal(anna.dev.pub).cert = fake;
  await pull(b, caller(a, bohdan));
  assert.equal(b.journal(anna.dev.pub).cert.box, anna.box.pub);
});

/** Ключі підпису для другого пристрою. */
async function newDevKeys() {
  return (await newIdentity()).dev;
}
