// Таблиця маршрутів: #/u/1 — профіль, #/chat/3 — розмова, #/post/4 — допис …
import { profilePage } from './profile.js';
import { editPage } from './edit.js';
import { familiesPage, familyPage } from './family.js';
import { friendsPage } from './friends.js';
import { albumsPage, albumPage, photoPage } from './photos.js';
import { guestPage } from '../watch-party.js';
import { videosPage, videoPage } from './videos.js';
import { audioPage } from './audio.js';
import { podcastsPage, podcastPage } from './podcasts.js';
import { diskVideoPage } from './library.js';
import { groupPage } from './groups.js';
import { dialogsPage, chatPage } from './messages.js';
import { mediaPage } from './media.js';
import { feedPage, postPage } from './feed.js';
import { bookmarksPage } from './bookmarks.js';
import { notificationsPage } from './notifications.js';
import { searchPage } from './search.js';
import { settingsPage } from './settings.js';
import { adminPage } from './admin.js';
import { newsPage } from './news.js';
import { offlinePage, offlineVideoPage } from './offline.js';
import { nearbyPage } from './nearby.js';

export function registerRoutes(route, go) {
  route('/', () => go('/feed', { replace: true }));
  route('/feed', feedPage);
  route('/bookmarks', bookmarksPage);
  route('/media', mediaPage);
  route('/u/:id', profilePage);
  route('/edit', editPage);
  route('/friends', friendsPage);
  route('/family', familiesPage);
  route('/family/:id', familyPage);
  route('/albums/:id', albumsPage);
  route('/album/:id', albumPage);
  route('/photo/:id', photoPage);
  route('/videos', videosPage);
  route('/watch', guestPage);
  route('/video/:id', videoPage);
  route('/audio', audioPage);
  route('/podcasts', podcastsPage);
  route('/podcast/:id', podcastPage);
  route('/disk/video', diskVideoPage);
  route('/chat', dialogsPage);
  route('/chat/:id', chatPage);
  route('/chat/group/:id', groupPage);
  route('/post/:id', postPage);
  route('/notifications', notificationsPage);
  route('/search', searchPage);
  // одна сторінка: спільне для всіх — вкладка, яку бачить адміністратор (стара адреса #/admin працює далі)
  route('/settings', (ctx) => (ctx.query.tab === 'admin' ? adminPage : settingsPage)(ctx));
  route('/admin', adminPage);
  route('/news', newsPage);
  route('/offline', offlinePage);
  route('/offline/video', offlineVideoPage);
  route('/nearby', nearbyPage);
}
