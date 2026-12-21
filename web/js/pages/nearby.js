// «Поруч»: люди зі Здибанкою в тій самій мережі. Знайомство з кодом, а далі друзі обмінюються
// дописами, фото й коментарями щоразу, коли опиняються поруч, — без спільного сервера.
// Тут же — свої пристрої: новий комп’ютер чи телефон приєднується до вас з кодом, і на ньому все ваше.
import { qrButtons } from '../components/qr.js';
import { mountActivity } from '../components/activity.js';
import { spaceUsage } from '../components/space.js';
import { get, post, del, on } from '../api.js';
import { setMe } from '../state.js';
import { html, action, formHandler, busy, setTitle, pageHead, toast, fdate, pl, NO_AVATAR, confirmBox } from '../ui.js';
import { icon } from '../icons.js';
import { reload, current } from '../router.js';
import { syncLinks, reopenLink, showLinking, syncLinking, linkingShown } from '../linkmodal.js';
import { tr } from '../i18n.js';

const fmtCode = (c) => (c ? `${c.slice(0, 3)} ${c.slice(3)}` : '');

function personActs(x, canLink, join) {
  // людина прийшла приєднати цей пристрій: лише «Це я» (знайомство зробило б профіль таким, що вже не приєднаєш)
  if (join && x.status === 'none') {
    return html`<a role="button" tabindex="0" class="btn btn_small" data-act="near-link" data-pid="${x.id}"
      data-name="${`${x.first_name} ${x.last_name}`.trim()}" title="Це ви на іншому своєму пристрої — приєднати цей пристрій до себе">${icon('link', 16)}Це я</a>`;
  }
  if (x.status === 'self') return html`<span class="chip">${icon('monitor', 14)} ваш пристрій</span>`;
  if (x.status === 'removed') return html`<span class="chip">${icon('monitor', 14)} прибраний пристрій</span>`;
  if (x.status === 'friends') {
    return html`
      ${x.fresh ? html`<span class="chip chip_accent">${icon('bell', 14)} ${pl(x.fresh, 'новий запис', 'нові записи', 'нових записів')}</span>` : html`<span class="chip chip_accent">${icon('user-check', 14)} У друзях</span>`}
      ${x.user_id ? html`<a href="#/chat/${x.user_id}" class="btn btn_small btn_gray">${icon('chat', 16)}Написати</a>` : ''}`;
  }
  if (x.status === 'requested') {
    return html`<div class="near_code"><div><span>Код</span> <b>${fmtCode(x.code)}</b></div><small>Чекаємо, поки підтвердять. У друга має бути такий самий код</small></div>`;
  }
  if (x.status === 'incoming') {
    return html`
      <div class="near_code"><div><span>Код</span> <b>${fmtCode(x.code)}</b></div><small>Прийміть, лише якщо в друга такий самий код</small></div>
      <a role="button" tabindex="0" class="btn btn_small" data-act="near-accept" data-id="${x.user_id}">${icon('check', 16)}Прийняти</a>
      <a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="near-decline" data-id="${x.user_id}">Відхилити</a>`;
  }
  return html`
    <a role="button" tabindex="0" class="btn btn_small" data-act="near-request" data-pid="${x.id}">${icon('user-plus', 16)}Познайомитися</a>
    ${canLink ? html`<a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="near-link" data-pid="${x.id}"
      data-name="${`${x.first_name} ${x.last_name}`.trim()}" title="Це ви на іншому своєму пристрої — приєднати цей пристрій до себе">${icon('link', 16)}Це я</a>` : ''}`;
}

/** Коли приєднано й коли пристрій востаннє щось записав: так видно старий пристрій чи мертвий дублікат. */
const deviceSub = (d) => [d.since ? tr`приєднано ${fdate(d.since)}` : '', d.last ? tr`востаннє активний ${fdate(d.last)}` : ''].filter(Boolean).join(' · ');

/** Мої пристрої: цей і приєднані (той, що поруч, — позначено); старий чи дублікат можна прибрати. */
export function devicesBlock(r) {
  if (!r.devices?.length) return '';
  const removed = r.devices.some((d) => d.self && d.removed);
  return html`
    <div class="page_block near_page">
      <div class="sub_head">Мої пристрої
        ${r.devices.length > 1 && !removed ? html`<button type="button" class="btn btn_small btn_gray devices_sync" data-act="devices-sync"
          title="Знайти свої пристрої в мережі й обмінятися з ними всім новим зараз, не чекаючи">${icon('repeat', 16)}Синхронізувати пристрої</button>` : ''}</div>
      ${removed ? html`<p class="hint">Цей пристрій прибрали з іншого вашого пристрою: ваші пристрої й друзі більше не обмінюються з ним новинами й повідомленнями. Щоб користуватися ним знову, очистьте профіль у налаштуваннях і приєднайте пристрій заново.</p>` : ''}
      <div class="near_devices">${r.devices.map((d) => html`
        <div class="near_device">
          <span class="near_device_ico">${icon('monitor', 20)}</span>
          <div class="person_info">
            <span class="person_name">${d.name}</span>
            <div class="person_sub">${d.self ? tr('цей пристрій') : deviceSub(d)}</div>
          </div>
          ${d.near && !d.self ? html`<span class="chip chip_accent">${icon('wifi', 14)} поруч</span>` : ''}
          ${!d.self && !removed ? html`<a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="device-remove" data-dev="${d.dev}"
            data-name="${d.name}" aria-label="Прибрати пристрій «${d.name}»">Прибрати</a>` : ''}
        </div>`)}
      </div>
      ${r.devices.length < 2 ? html`<p class="hint">Щоб приєднати ще один свій пристрій, телефон чи комп’ютер, відкрийте на ньому Здибанку в цій самій мережі й виберіть «Приєднати цей пристрій». Потім там знайдіть себе в «Поруч», натисніть «Це я» й підтвердьте тут такий самий код.</p>` : ''}
    </div>`;
}

/** Скільки займають відео й музика з інших пристроїв; межу й завантаження відео друзів змінюють у «Налаштуваннях». */
function spaceBlock(s) {
  if (!s) return '';
  return html`
    <div class="page_block near_page">
      <div class="sub_head">Місце під відео й музику з інших пристроїв</div>
      <div class="near_space">
        ${spaceUsage(s)}
        <a href="#/settings" class="btn btn_gray btn_small">Змінити в налаштуваннях</a>
      </div>
      <p class="hint">${s.auto ? tr('Відео й музика друзів завантажуються сюди самі.') : tr('Відео й музика друзів завантажуються лише тоді, коли ви натиснете «Завантажити».')}</p>
    </div>`;
}

/**
 * Новий пристрій просить стати вашим: відповідають у вікні поверх застосунку (linkmodal.js). Тут — лише заявки,
 * вікно яких закрили, не відповівши: щоб відкрити його знову.
 */
function linkRequests(links) {
  if (!links.length) return '';
  return html`
    <div class="page_block near_page near_link">
      ${links.map((l) => html`
        <div class="person_row near_row">
          <span class="near_device_ico">${icon('monitor', 22)}</span>
          <div class="person_info">
            <span class="person_name">«${l.name}» хоче стати вашим пристроєм</span>
            <div class="person_sub">Заявка чекає на вашу відповідь кілька хвилин.</div>
          </div>
          <div class="person_acts">
            <a role="button" tabindex="0" class="btn btn_small" data-act="link-answer" data-id="${l.id}">Відповісти</a>
          </div>
        </div>`)}
    </div>`;
}

/** Цей пристрій приєднується до вас з іншого: код, відповідь, результат. Поки код у вікні (linkmodal.js) — тут нічого. */
function linkState(l) {
  if (!l || (l.state === 'wait' && linkingShown())) return '';
  const who = l.name ? tr`профілю «${l.name}»` : tr('вашого профілю');
  const texts = {
    wait: html`Приєднуємо цей пристрій до ${who}. Підтвердіть на тому пристрої, якщо там такий самий код.`,
    done: html`Пристрій приєднано: тут з’являться ваші профіль, друзі, дописи, відео, музика й повідомлення з іншого пристрою.`,
    no: html`На тому пристрої відмовили.`,
    failed: html`Не вдалося приєднати пристрій — спробуйте ще раз.`,
  };
  return html`
    <div class="page_block near_page near_link">
      <div class="person_row near_row">
        <span class="near_device_ico">${icon(l.state === 'done' ? 'check' : 'link', 22)}</span>
        <div class="person_info"><span class="person_name">${texts[l.state] || texts.wait}</span></div>
        <div class="person_acts">
          ${l.state === 'wait' ? html`<div class="near_code"><div><span>Код</span> <b>${fmtCode(l.code)}</b></div></div>` : ''}
          <a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="link-cancel">${l.state === 'wait' ? tr('Скасувати') : tr('Добре')}</a>
        </div>
      </div>
    </div>`;
}

function personRow(x, peer, canLink, join) {
  const name = `${x.first_name} ${x.last_name}`.trim();
  const sync = peer.syncing ? tr('Синхронізація…') : peer.error ? tr('Не вдалося синхронізувати')
    : peer.synced ? tr`Оновлено ${fdate(Math.floor(peer.synced / 1000))}` : tr('Очікуємо обміну');
  const ava = html`<span class="person_ava ava is_online"><img src="${x.avatar || NO_AVATAR}" alt="" loading="lazy"></span>`;
  return html`
    <div class="person_row near_row">
      ${x.user_id && x.status === 'friends' ? html`<a href="#/u/${x.user_id}">${ava}</a>` : ava}
      <div class="person_info">
        ${x.user_id && x.status === 'friends' ? html`<a href="#/u/${x.user_id}" class="person_name">${name}</a>` : html`<span class="person_name">${name}</span>`}
        <div class="person_sub">${peer.device || tr('Здибанка')} · ${peer.via === 'mdns' ? tr('у цій мережі') : peer.base.replace(/^https?:\/\//, '')}</div>
        ${['friends', 'self'].includes(x.status) ? html`<div class="person_status${peer.error && !peer.syncing ? ' sync_error' : ''}">${sync}</div>` : ''}
      </div>
      <div class="person_acts">${personActs(x, canLink, join)}</div>
    </div>`;
}

let linkWas = null;

export async function nearbyPage(ctx) {
  setTitle(tr('Поруч'));
  const r = await get('/p2p/nearby');
  if (!ctx.alive()) return;
  // щойно приєдналися до себе з іншого пристрою — ім’я й аватарка тепер звідти
  if (r.link?.state === 'done' && linkWas !== 'done') get('/me').then((m) => setMe(m.user)).catch(() => {});
  linkWas = r.link?.state || null;
  const people = r.peers.flatMap((p) => p.people.map((x) => ({ x, p })));
  const count = new Set(people.filter(({ x }) => !['self', 'removed'].includes(x.status)).map(({ x }) => x.id)).size;
  // спершу ті, хто чекає відповіді, потім незнайомі, потім друзі
  const order = { incoming: 0, requested: 1, none: 2, friends: 3, self: 4, removed: 5 };
  people.sort((a, b) => order[a.x.status] - order[b.x.status]);

  // щойно зареєструвалися, щоб приєднати цей пристрій (екран першого запуску → «Приєднати цей пристрій»)
  const join = !!ctx.query.join && r.can_link && !r.link;

  // заявки й код приєднання — вікнами поверх застосунку
  const closedAsks = syncLinks(r.links);
  syncLinking(r.link);

  ctx.render(html`
    ${linkRequests(closedAsks)}
    ${linkState(r.link)}
    ${join ? html`<div class="page_block near_page near_link near_join">
      <div class="sub_head">${icon('link', 18)} Приєднайте цей пристрій до себе</div>
      <p>Відкрийте Здибанку на іншому своєму пристрої в цій самій мережі Wi‑Fi. Коли ви з’явитеся в списку нижче, натисніть «Це я» біля себе, а на тому пристрої підтвердьте такий самий код.</p>
    </div>` : ''}
    <div class="page_block near_overview">
      <span class="near_radar" aria-hidden="true">${icon('wifi', 36)}</span>
      ${pageHead(tr('Поруч'))}
      <div class="near_stats">
        <span>${icon('users', 18)}${pl(count, 'людина', 'людини', 'людей')}</span>
        <span>${icon('monitor', 18)}${pl(r.peers.length, 'пристрій', 'пристрої', 'пристроїв')}</span>
      </div>
      <p>${r.discovery ? tr('Автоматичний пошук у локальній мережі') : tr('Автопошук вимкнено · підключення за адресою')}</p>
    </div>
    <div class="near_layout">
    <div class="near_primary">
    <div class="page_block near_page">
      <div class="sync_head"><h2>У мережі</h2>
        <button class="btn btn_small btn_gray" data-act="near-sync">${icon('repeat', 16)}Оновити</button>
      </div>
      ${people.length
        ? html`<div class="person_list">${people.map(({ x, p }) => personRow(x, p, r.can_link && !r.link, join))}</div>`
        : html`<div class="empty near_empty"><b>Поруч поки нікого</b>${r.discovery
          ? tr('Інші люди з’являться тут, коли відкриють Здибанку в цій мережі Wi-Fi.')
          : tr('Введіть адресу друга або відскануйте його QR-код, щоб обмінятися новинами.')}</div>`}
    </div>
    <div class="sync_box"></div>
    </div>
    <div class="near_side">
    <div class="page_block near_page">
      <div class="sub_head">Підключитися за адресою</div>
      <form class="near_form" data-form="near-connect">
        <input name="address" placeholder="Наприклад, 192.168.1.20:3000" aria-label="Адреса друга" autocomplete="off" required>
        <button class="btn">Підключитися</button>
      </form>
      ${qrButtons(r.addresses || [])}
      ${r.addresses?.length ? html`<p class="hint near_mine">Ваша адреса для друга: ${r.addresses.map((a, i) => html`${i ? ', ' : ''}<b>${a}</b>`)}</p>` : ''}
      ${r.manual.length ? html`<div class="near_manual">${r.manual.map((a) => html`
        <span class="chip">${a.replace(/^https?:\/\//, '')}<a role="button" tabindex="0" class="near_forget" data-act="near-forget" data-address="${a}" title="Забути адресу" aria-label="Забути адресу ${a}">${icon('x', 14)}</a></span>`)}</div>` : ''}
    </div>
    ${devicesBlock(r)}
    ${spaceBlock(r.space)}
    </div>
    </div>`);

  mountActivity(ctx);
  const editing = () => ctx.el.contains(document.activeElement) || !!ctx.el.querySelector('.near_form input')?.value;
  // хтось прийшов чи пішов, прийшла заявка або нове від друзів
  const off = on('p2p', () => {
    if (current.path === '/nearby' && !editing()) reload();
  });
  const timer = setInterval(() => {
    if (!editing()) reload();
  }, 15000);
  ctx.onLeave(() => {
    off();
    clearInterval(timer);
  });
}

action('near-request', async (el) => {
  const r = await busy(el, () => post('/p2p/request', { id: el.dataset.pid }));
  if (r?.code) toast(tr`Код знайомства: ${fmtCode(r.code)}. Перевірте, що в друга такий самий`);
  else if (r?.mutual) toast(tr('Друг саме попросив вас про те саме — тепер ви друзі'));
  reload();
});

action('near-accept', async (el) => {
  await busy(el, () => post(`/friends/${el.dataset.id}`));
  toast(tr('Тепер ви друзі'));
  reload();
});

action('near-decline', async (el) => {
  if (!(await confirmBox(tr('Відхилити знайомство?'), { ok: tr('Відхилити') }))) return;
  await busy(el, () => del(`/friends/${el.dataset.id}`));
  reload();
});

action('near-link', async (el) => {
  const ok = await confirmBox(tr`Тут з’явиться все з того пристрою: профіль, друзі, дописи, відео, музика й повідомлення. Підтвердити доведеться на ньому.`, {
    title: tr`Це ви — «${el.dataset.name}»?`,
    ok: tr('Приєднати'),
  });
  if (!ok) return;
  const r = await busy(el, () => post('/p2p/link', { id: el.dataset.pid }));
  if (r?.code) showLinking({ code: r.code, name: el.dataset.name });
  reload();
});

action('link-answer', (el) => reopenLink(Number(el.dataset.id)));

action('link-cancel', async (el) => {
  await busy(el, () => del('/p2p/link'));
  reload();
});

action('device-remove', async (el) => {
  const ok = await confirmBox(tr('Він зникне з ваших пристроїв, а ваші пристрої й друзі перестануть надсилати йому новини й повідомлення. Усе, що вже опубліковано з нього, лишиться. Щоб користуватися ним знову, на ньому доведеться очистити профіль і приєднати його заново.'), {
    title: tr`Прибрати «${el.dataset.name}»?`,
    ok: tr('Прибрати'),
  });
  if (!ok) return;
  const r = await busy(el, () => del(`/p2p/devices/${encodeURIComponent(el.dataset.dev)}`));
  if (r) toast(tr`Пристрій «${el.dataset.name}» прибрано`);
  reload();
});

action('devices-sync', async (el) => {
  const r = await busy(el, () => post('/p2p/devices/sync'));
  if (!r) return;
  toast(r.near
    ? tr`Синхронізовано з ${pl(r.near, 'пристроєм', 'пристроями', 'пристроями')} · ${r.entries ? tr`отримано ${pl(r.entries, 'запис', 'записи', 'записів')}` : tr('нового з них нічого')}`
    : tr('Інших ваших пристроїв зараз не видно. Відкрийте Здибанку на них у тій самій мережі Wi‑Fi і спробуйте ще раз'));
  reload();
});

action('near-sync', async (el) => {
  const r = await busy(el, () => post('/p2p/sync'));
  if (!r) return;
  toast(r.peers ? (r.entries ? tr`Отримано ${pl(r.entries, 'запис', 'записи', 'записів')}` : tr('Нового нічого')) : tr('Поруч нікого'));
  if (el.isConnected && !document.querySelector('.near_form input')?.value) reload();
});

action('near-forget', async (el) => {
  await post('/p2p/forget', { address: el.dataset.address });
  reload();
});

formHandler('near-connect', async (form) => {
  const btn = form.querySelector('button');
  const r = await busy(btn, () => post('/p2p/connect', { address: form.address.value }));
  if (r) {
    toast(r.people ? tr`Підключено: ${pl(r.people, 'людина', 'людини', 'людей')}` : tr('Підключено'));
    form.reset();
    reload();
  }
});
