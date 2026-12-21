import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { int } from '../util.js';
import { closeGroup, createGroup, groupPage, invite, listGroups, membership, readGroup, sendGroup } from '../groups.js';

const r = Router();
r.use('/chats', requireAuth, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

r.get('/chats', (req, res) => res.json({ items: listGroups(req.user.id) }));
r.post('/chats', (req, res) => {
  const id = createGroup(req.user.id, req.body?.title, req.body?.members);
  res.status(201).json(groupPage(id, req.user.id));
});
r.get('/chats/:id', (req, res) => {
  res.json(groupPage(int(req.params.id), req.user.id, int(req.query.before_id) || undefined));
});
r.post('/chats/:id/invite', (req, res) => {
  invite(int(req.params.id), req.user.id, req.body?.members);
  res.json({ ok: true });
});
for (const action of ['join', 'leave', 'remove']) {
  r.post('/chats/:id/' + action, (req, res) => {
    membership(int(req.params.id), req.user.id, action, req.body?.token);
    res.json({ ok: true });
  });
}
r.post('/chats/:id/close', (req, res) => {
  closeGroup(int(req.params.id), req.user.id);
  res.json({ ok: true });
});
r.post('/chats/:id/messages', (req, res) => {
  sendGroup(int(req.params.id), req.user.id, req.body?.text);
  res.status(201).json({ ok: true });
});
r.post('/chats/:id/read', (req, res) => {
  readGroup(int(req.params.id), req.user.id, int(req.body?.through));
  res.json({ ok: true });
});

export default r;
