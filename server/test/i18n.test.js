// Мови: усі тексти в коді обгорнуто й перекладено, а сервер відповідає мовою того, хто питає.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AREAS, check } from '../../scripts/i18n.mjs';
import { translateMarkup } from '../../web/js/i18n.js';
import { startServer } from './helpers.js';

let srv;
before(async () => {
  srv = await startServer({ WEB_LANG: 'uk' });
});
after(() => srv.close());

const ask = (path, lang, opts = {}) => fetch(`${srv.base}/api${path}`, { ...opts, headers: { 'Accept-Language': lang, ...opts.headers } });
const errorOf = async (...args) => (await (await ask(...args)).json()).error;

for (const area of Object.keys(AREAS)) {
  test(`словник «${area}»: кожен текст обгорнуто, перекладено, і підстановки ті самі`, async () => {
    const r = await check(area);
    assert.ok(r.used.size > 50);
    for (const list of ['bare', 'missing', 'broken', 'stale']) assert.deepEqual(r[list], [], list);
  });
}

test('шаблон html: текст і атрибути перекладаються окремо, підстановки переставляються', () => {
  const dict = { 'Ще {0} з {1}': 'Of {1}, {0} more', 'Друзі': 'Friends' };
  const out = translateMarkup(['<b title="Друзі">Ще ', ' з ', '</b> <i>Друзі</i>'], (k) => dict[k]);
  assert.equal(out, '<b title="Friends">Of \u00011\u0002, \u00010\u0002 more</b> <i>Friends</i>');
});

test('помилка — мовою запиту; без мови чи з незнайомою — мовою сервера', async () => {
  assert.equal(await errorOf('/feed', 'en'), 'You need to log in');
  assert.equal(await errorOf('/feed', 'uk'), 'Потрібно увійти');
  assert.equal(await errorOf('/feed', 'de-DE,de;q=0.9'), 'Потрібно увійти');
});

test('мова запиту не губиться в завантаженні файлів', async () => {
  const me = await srv.register('mova', 'Мова');
  const send = (lang, name = 'нотатки.txt') => {
    const f = new FormData();
    f.append('audio', new Blob(['не музика'], { type: 'text/plain' }), name);
    return errorOf('/audio', lang, { method: 'POST', body: f, headers: { Authorization: `Bearer ${me.token}` } });
  };
  assert.deepEqual(await Promise.all([send('en'), send('uk')]), ['The file “нотатки.txt” does not look like audio', 'Файл «нотатки.txt» не схожий на аудіо']);
  const empty = (lang) => errorOf('/audio', lang, { method: 'POST', body: new FormData(), headers: { Authorization: `Bearer ${me.token}` } });
  assert.deepEqual(await Promise.all([empty('en'), empty('uk')]), ['Choose an audio file', 'Оберіть аудіофайл']);
});

test('WEB_LANG: сторінка одразу цією мовою для тих, хто ще не вибирав', async () => {
  const js = await (await fetch(`${srv.base}/config.js`)).text();
  const window = {};
  new Function('window', js)(window);
  assert.deepEqual(window.ZDYBANKA_CONFIG, { apiBase: '', app: false, lang: 'uk' });
});
