// Текст і посилання на медіатеку зберігаємо окремо від великих файлів.
// Обидві частини змінюються в одній транзакції IndexedDB.
import { getServer, on } from '../api.js';
import { me } from '../state.js';
import { tr } from '../i18n.js';

export class DraftConflict extends Error {}

let opening;
let session = 0;
function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const request = indexedDB.open('zd_post_drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(tr('Сховище зайняте')));
    request.onsuccess = () => resolve(request.result);
  });
  return opening;
}

async function transaction(mode, run) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('drafts', mode);
    tx.onabort = () => reject(tx.error || new Error(tr('Збереження перервано')));
    const result = run(tx.objectStore('drafts'));
    tx.oncomplete = () => resolve(result?.());
  });
}

on('me', (user) => {
  if (user) return;
  session++;
  transaction('readwrite', (store) => { store.clear(); }).catch(() => {});
});

export function postDraft(ownerId) {
  const key = JSON.stringify([getServer(), me().id, ownerId]);
  const photosKey = [key, 'photos'];
  const started = session;
  let revision;
  return {
    key,
    get hasSavedDraft() { return !!revision; },
    async read() {
      const draft = await transaction('readonly', (store) => {
        const meta = store.get(key);
        const images = store.get(photosKey);
        return () => ({ ...meta.result, photos: images.result || [] });
      });
      revision = draft.revision;
      return draft;
    },
    async write(draft, includePhotos) {
      if (session !== started) return;
      const next = draft && (Date.now() + '-' + Math.random());
      const meta = draft && { text: draft.text, video: draft.video, audio: draft.audio, revision: next };
      const photos = includePhotos && draft?.photos.map(({ blob, name, width, height }) => ({ blob, name, width, height }));
      // За час публікації інша вкладка могла вже записати нову чернетку.
      const saved = await transaction('readwrite', (store) => {
        const current = store.get(key);
        let changed = false;
        current.onsuccess = () => {
          if (session !== started || current.result?.revision !== revision) return;
          if (meta) store.put(meta, key);
          else store.delete(key);
          if (!meta || (photos && !photos.length)) store.delete(photosKey);
          else if (photos) store.put(photos, photosKey);
          changed = true;
        };
        return () => changed;
      });
      if (!saved) throw new DraftConflict();
      revision = next || undefined;
    },
  };
}
