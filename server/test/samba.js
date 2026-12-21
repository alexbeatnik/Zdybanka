// Справжній NAS для тестів: Samba на тимчасовій теці (brew install samba або apt install samba) і проксі між
// сервером і NAS, що вдає погану мережу: повільний Wi‑Fi, обрив, тиша, NAS, що прокидається.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { waitFor } from './helpers.js';

export const SMBD = [process.env.SMBD, '/opt/homebrew/sbin/samba-dot-org-smbd', '/usr/local/sbin/samba-dot-org-smbd', process.platform === 'linux' && '/usr/sbin/smbd']
  .find((p) => p && fs.existsSync(p));
const PDBEDIT = SMBD && ['/opt/homebrew/bin/pdbedit', '/usr/local/bin/pdbedit', '/usr/bin/pdbedit'].find((p) => fs.existsSync(p));
export const noSamba = SMBD && PDBEDIT ? false : 'Samba не встановлено';
/** Samba пускає лише тих, хто є в системі, — тож логін на NAS той самий, що й у того, хто запускає тести. */
export const USER = os.userInfo().username;

export const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const listening = (p) => new Promise((resolve) => {
  const c = net.connect(p, '127.0.0.1', () => { c.destroy(); resolve(true); });
  c.on('error', () => resolve(false));
});

/**
 * NAS: makeSamba({ files: { 'Video/a.mp4': буфер }, shares: { Video: 'read only = yes' }, global: 'рядки [global]', pass }).
 * Спільна папка Назва — тека share/Назва. Повертає { port, dir, file(rel), start(conf?), stop(), pause(), resume(), password(p), close() }.
 */
export async function makeSamba({ files = {}, shares, global = '', pass }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-smb-'));
  const port = await freePort();
  const file = (rel) => path.join(dir, 'share', rel);
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), data);
  }
  for (const name of Object.keys(shares)) fs.mkdirSync(file(name), { recursive: true });
  for (const d of ['private', 'lock', 'state', 'cache', 'run', 'ncalrpc']) fs.mkdirSync(path.join(dir, d));
  const conf = path.join(dir, 'smb.conf');
  const write = (extra) => fs.writeFileSync(conf, `[global]
  server role = standalone server
  smb ports = ${port}
  interfaces = 127.0.0.1
  bind interfaces only = yes
  private dir = ${dir}/private
  lock directory = ${dir}/lock
  state directory = ${dir}/state
  cache directory = ${dir}/cache
  pid directory = ${dir}/run
  ncalrpc dir = ${dir}/ncalrpc
  log file = ${dir}/smbd.log
  passdb backend = tdbsam:${dir}/private/passdb.tdb
  map to guest = Bad User
  server min protocol = SMB2_10
  disable netbios = yes
  load printers = no
  printing = bsd
  printcap name = /dev/null
  disable spoolss = yes
${extra}
${Object.entries(shares).map(([name, opts]) => `[${name}]\n  path = ${file(name)}\n  ${opts}\n`).join('')}`);
  write(global);
  const pdbedit = (args, input) => {
    const r = spawnSync(PDBEDIT, ['-s', conf, ...args], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  if (pass) pdbedit(['-a', '-u', USER, '-t'], `${pass}\n${pass}\n`);

  let smbd = null;
  const nas = {
    port,
    dir,
    file,
    /** global — інші рядки [global] (інший NAS: лише SMB 3, шифрування тощо) */
    async start(globalLines) {
      if (globalLines !== undefined) write(globalLines);
      // своя група процесів: зупиняючись, smbd надсилає сигнал усій групі — тестам він не потрібен
      smbd = spawn(SMBD, ['--foreground', '--no-process-group', '--debug-stdout', '-s', conf], { stdio: 'ignore', detached: true });
      await waitFor(() => listening(port), { timeout: 15000 });
    },
    async stop() {
      if (!smbd || smbd.exitCode !== null) return;
      const gone = new Promise((resolve) => smbd.once('exit', resolve));
      smbd.kill('SIGTERM');
      await gone;
      // процеси на з’єднання (по одному на клієнта) живуть ще мить після головного
      spawnSync('pkill', ['-f', conf]);
      await waitFor(() => listening(port).then((x) => !x), { timeout: 5000 });
    },
    /** NAS завис: smbd і його процеси на з’єднання — в одній групі */
    pause: () => process.kill(-smbd.pid, 'SIGSTOP'),
    resume: () => process.kill(-smbd.pid, 'SIGCONT'),
    /** На NAS змінили пароль */
    password: (p) => {
      pdbedit(['-x', '-u', USER]);
      pdbedit(['-a', '-u', USER, '-t'], `${p}\n${p}\n`);
    },
    async close() {
      if (smbd && smbd.exitCode === null) {
        try {
          nas.resume();
        } catch {}
        await nas.stop();
      }
      // помічники Samba для переліку спільних папок (samba-dcerpcd) живуть у своїй групі процесів
      spawnSync('pkill', ['-f', dir]);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  await nas.start();
  return nas;
}

/**
 * Мережа між сервером і NAS, якою можна керувати: proxy.port — куди підключатися замість NAS.
 * - set({ rate, latency }) — швидкість від NAS (байт/с, 0 — без обмежень) і затримка в обидва боки, мс;
 * - mute() / unmute() — тиша: нічого не доходить, але з’єднання не рветься (Wi‑Fi зник, NAS заснув);
 * - freezeOld() — тиша лише в наявних з’єднаннях, нові працюють (NAS перезавантажився, а розриву ми не почули);
 * - hold(ms) — відповіді NAS затримуються на ms (диск NAS розкручується після сну);
 * - cut() — обрив усіх з’єднань (NAS перезавантажили, роутер перезапустили);
 * - opened — скільки з’єднань відкрито через проксі; received — скільки байтів передано від NAS.
 */
export async function faultProxy(target) {
  const conns = new Set();
  const state = { rate: 0, latency: 0, muted: false, holdUntil: 0 };
  const proxy = { port: 0, opened: 0, received: 0 };

  const server = net.createServer((client) => {
    proxy.opened++;
    const upstream = net.connect(target, '127.0.0.1');
    const c = { client, upstream, muted: state.muted, pumps: [] };
    conns.add(c);
    const end = () => {
      conns.delete(c);
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on('error', end);
      s.on('close', end);
    }
    c.pumps.push(pipe(client, upstream, c, false), pipe(upstream, client, c, true));
  });

  /** src → dst з обмеженнями; fromNas — напрямок від NAS (його й обмежує швидкість). */
  function pipe(src, dst, c, fromNas) {
    const q = []; // [{ buf, at }]
    let timer = null;
    let budget = 0;
    let last = Date.now();
    const kick = (ms = 0) => {
      // setTimeout(…, 0) у Node — щонайменше 1 мс: це вже була б затримка
      if (!timer) timer = ms > 0 ? setTimeout(pump, ms) : setImmediate(pump);
    };
    function pump() {
      timer = null;
      if (dst.destroyed) return;
      const now = Date.now();
      if (c.muted) return; // unmute() штовхне знову
      if (fromNas && state.holdUntil > now) return kick(state.holdUntil - now);
      const rate = fromNas ? state.rate : 0;
      budget = Math.min(budget + ((now - last) * rate) / 1000, Math.max(rate / 10, 1));
      last = now;
      while (q.length) {
        const head = q[0];
        if (head.at > now) return kick(head.at - now);
        let buf = head.buf;
        if (rate) {
          const n = Math.floor(budget);
          if (n <= 0) return kick(20);
          if (buf.length > n) {
            head.buf = buf.subarray(n);
            buf = buf.subarray(0, n);
          } else q.shift();
          budget -= buf.length;
        } else q.shift();
        if (fromNas) proxy.received += buf.length;
        dst.write(buf);
      }
      if (src.isPaused()) src.resume();
    }
    src.on('data', (buf) => {
      q.push({ buf, at: Date.now() + state.latency });
      if (q.length > 32) src.pause(); // далі — як TCP: відправник чекає
      kick();
    });
    return { kick: () => kick() };
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.port = server.address().port;
  const wake = () => {
    for (const c of conns) for (const p of c.pumps) p.kick();
  };
  return Object.assign(proxy, {
    set({ rate = 0, latency = 0 } = {}) {
      Object.assign(state, { rate, latency });
      wake();
    },
    mute() {
      state.muted = true;
      for (const c of conns) c.muted = true;
    },
    unmute() {
      state.muted = false;
      for (const c of conns) c.muted = false;
      wake();
    },
    freezeOld() {
      for (const c of conns) c.muted = true;
    },
    hold(ms) {
      state.holdUntil = Date.now() + ms;
    },
    cut() {
      for (const c of [...conns]) {
        c.client.resetAndDestroy();
        c.upstream.destroy();
      }
    },
    reset() {
      Object.assign(state, { rate: 0, latency: 0, muted: false, holdUntil: 0 });
      for (const c of conns) c.muted = false;
      wake();
    },
    close() {
      for (const c of [...conns]) {
        c.client.destroy();
        c.upstream.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  });
}
