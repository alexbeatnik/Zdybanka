// Свій новий пристрій: заявка й код — вікном поверх застосунку, хай би де людина була, а не рядком у «Поруч».
//
// Старий пристрій відкриває вікно, щойно новий попросить стати вашим (подія link_request), і ще раз у «Поруч»
// для заявок, які досі чекають. Закрили вікно, не відповівши, — заявка чекає далі (до 10 хвилин), а в «Поруч»
// лишається рядок «Відповісти».
// Новий пристрій після «Це я» показує вікно з кодом, поки той не відповість, а потім — що вийшло.
import { get, post, del, on } from './api.js';
import { html, modal, toast } from './ui.js';
import { setMe } from './state.js';
import { reload, current } from './router.js';
import { tr } from './i18n.js';

const fmtCode = (c) => (c ? `${c.slice(0, 3)} ${c.slice(3)}` : '');
const codeBox = (code) => html`
  <div class="link_code" style="text-align:center;margin:18px 0 6px">
    <div style="color:var(--text-3);font-size:13px">Код</div>
    <b style="font-size:34px;letter-spacing:.12em;font-variant-numeric:tabular-nums;color:var(--accent-ink)">${fmtCode(code)}</b>
  </div>`;

/* ---------- Старий пристрій: «Так, це мій» чи «Ні» ---------- */

const ARM_MS = 700; // скільки після появи вікна кнопки ще не відповідають
const asks = new Map(); // id заявки → { box, code, gone }; gone — заявки вже немає, вікно закрили самі
const later = new Set(); // заявки, які закрили, не відповівши
let pending = []; // заявки, що чекають (з останнього «Поруч»)

/** Вікно заявки { id, name, code }. Той самий код уже показано — нічого; новий код (почали спочатку) — вікно заново. */
export function askLink({ id, name, code }) {
  if (!id || !code) return;
  const have = asks.get(id);
  if (have?.code === code) return;
  if (have) {
    have.gone = true;
    have.box.close();
  }
  later.delete(id);
  let answered = false;
  const entry = { code, gone: false };
  // вікно з’являється раптово, поверх того, що людина робила: перша мить — без відповіді (палець чи Enter,
  // що вже були в дорозі), фокус — на самому вікні, а «Так, це мій» — лише після позначки, що код звірено
  const shownAt = Date.now();
  entry.box = modal({
    title: tr('Новий пристрій'),
    autofocus: false,
    body: html`
      <div class="box_text">
        <p><b>«${name || tr('Новий пристрій')}»</b> хоче стати вашим пристроєм. На ньому з’явиться все ваше: профіль, друзі, дописи, відео, музика й повідомлення.</p>
        <p>Підтверджуйте, лише якщо це справді ваш пристрій і на його екрані такий самий код.</p>
      </div>
      ${codeBox(code)}
      <label class="link_check" style="display:flex;gap:10px;align-items:flex-start;margin:14px 0 4px;cursor:pointer">
        <input type="checkbox" class="link_same" style="margin-top:2px;flex:none">
        <span>Це мій пристрій, і на його екрані такий самий код</span>
      </label>`,
    buttons: [
      {
        text: tr('Так, це мій'),
        primary: true,
        disabled: true,
        onClick: async () => {
          if (Date.now() - shownAt < ARM_MS || !entry.box.body.querySelector('.link_same')?.checked) return false;
          await post(`/p2p/links/${id}/approve`);
          answered = true;
          toast(tr('Пристрій приєднано — щойно він забере ключ, на ньому з’явиться все ваше'));
        },
      },
      {
        text: tr('Ні'),
        onClick: async () => {
          if (Date.now() - shownAt < ARM_MS) return false;
          await post(`/p2p/links/${id}/decline`);
          answered = true;
        },
      },
    ],
    onClose: () => {
      if (asks.get(id) === entry) asks.delete(id);
      if (answered || entry.gone) return;
      // закрили, не відповівши: заявка чекає далі, у «Поруч» — рядок «Відповісти»
      later.add(id);
      if (current.path === '/nearby') reload();
    },
  });
  const same = entry.box.body.querySelector('.link_same');
  same.onchange = () => {
    entry.box.buttons[0].disabled = !same.checked;
  };
  asks.set(id, entry);
}

/**
 * «Поруч»: заявки, що чекають, — вікнами (крім закритих без відповіді); вікна заявок, яких уже немає, — геть.
 * Повертає заявки, які закрили без відповіді: для них у «Поруч» рядок «Відповісти».
 */
export function syncLinks(links = []) {
  pending = links;
  const ids = new Set(links.map((l) => l.id));
  for (const [id, entry] of [...asks]) {
    if (ids.has(id)) continue;
    entry.gone = true;
    entry.box.close();
  }
  for (const id of [...later]) if (!ids.has(id)) later.delete(id);
  for (const l of links) if (!later.has(l.id)) askLink(l);
  return links.filter((l) => later.has(l.id));
}

/** «Відповісти» в «Поруч»: відкрити закрите вікно заявки знову. */
export function reopenLink(id) {
  const l = pending.find((x) => x.id === id);
  if (!l) return;
  later.delete(id);
  asks.delete(id);
  askLink(l);
}

/* ---------- Новий пристрій: код, поки той не відповість ---------- */

let waiting = null; // { box, stop }
let hidden = false; // вікно очікування закрили, не скасувавши: далі — рядок у «Поруч»

/** Чи зараз відкрите вікно очікування (тоді в «Поруч» рядка з кодом не треба). */
export const linkingShown = () => !!waiting;

const RESULTS = {
  done: [tr('Пристрій приєднано'), tr('Тут з’являться ваші профіль, друзі, дописи, відео, музика й повідомлення з іншого пристрою.')],
  no: [tr('Пристрій не приєднано'), tr('На тому пристрої відмовили.')],
  failed: [tr('Пристрій не приєднано'), tr('Не вдалося приєднати пристрій — спробуйте ще раз.')],
};

function showResult(state) {
  const [title, text] = RESULTS[state] || RESULTS.failed;
  // щойно приєдналися до себе — ім’я й аватарка тепер з того пристрою
  if (state === 'done') get('/me').then((m) => setMe(m.user)).catch(() => {});
  modal({
    title,
    body: html`<div class="box_text">${text}</div>`,
    buttons: [{ text: tr('Добре'), primary: true, onClick: () => del('/p2p/link').catch(() => {}) }],
  });
}

/** «Це я» на новому пристрої: { code, name } — вікно з кодом; коли той пристрій відповість, — що вийшло. */
export function showLinking({ code, name }) {
  waiting?.box.close();
  hidden = false;
  const who = name ? `«${name}»` : tr('вас');
  let cancelled = false;
  let busy = false;
  const check = async () => {
    if (busy || !waiting) return;
    busy = true;
    try {
      const l = (await get('/p2p/nearby')).link;
      if (!waiting || l?.state === 'wait') return;
      const box = waiting.box;
      cancelled = true; // не «сховали», а все: заявки вже немає чи є відповідь
      box.close();
      if (l) showResult(l.state);
    } catch {
      // сервер на мить недоступний — спитаємо ще
    } finally {
      busy = false;
    }
  };
  const off = on('p2p', check);
  const timer = setInterval(check, 4000);
  const box = modal({
    title: tr('Приєднуємо цей пристрій'),
    body: html`
      <div class="box_text">
        <p>Цей пристрій стане пристроєм ${who}. Підтвердіть на іншому своєму пристрої: там відкриється вікно з кодом. Погоджуйтеся, лише якщо код такий самий.</p>
      </div>
      ${codeBox(code)}`,
    buttons: [{
      text: tr('Скасувати'),
      onClick: async () => {
        await del('/p2p/link');
        cancelled = true;
      },
    }],
    onClose: () => {
      off();
      clearInterval(timer);
      waiting = null;
      if (!cancelled) hidden = true;
    },
  });
  waiting = { box };
}

/** «Поруч»: заявка цього пристрою ще чекає, а вікна немає (наприклад, застосунок перезапустили) — показати знову. */
export function syncLinking(link) {
  if (!link || link.state !== 'wait') hidden = false;
  else if (!waiting && !hidden) showLinking(link);
}
