/**
 * Сервер Здибанки всередині застосунку для комп’ютера.
 *
 * Застосунок — вузол Здибанки, як і телефон: він сам запускає той самий сервер, що й `npm start`, зі своєю базою,
 * в окремому процесі (utilityProcess — Node, вбудований в Electron). Сервер слухає всю мережу, тож друзі й інші
 * ваші пристрої дістаються до нього за адресою цього комп’ютера, а вікно застосунку — за 127.0.0.1.
 * Якщо сервер упаде, вікно не падає разом з ним: його можна перезапустити з налаштувань.
 *
 * Режим («local» — сервер тут, так за замовчуванням; «remote» — людина сама вибрала в налаштуваннях сервер деінде
 * в мережі), порт і тека з даними зберігаються в desktop.json у теці застосунку.
 */
import { utilityProcess } from 'electron';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { toolPath } from './tool-path.mjs';
import { lang, tr } from './i18n.mjs';

const LOG_LINES = 400;
const START_TIMEOUT = 60000;
const PORTS = 100; // якщо типовий порт зайнятий — шукаємо вільний серед стількох наступних
const RESTART = 75; // server/src/reset.js: сервер просить запустити його знову (власник очистив профіль)

/** Чи можна слухати цей порт. */
const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
});

export class ServerHost {
  /** entry — server/index.js; webDir — веб-клієнт для браузерів; configFile — desktop.json; dataDir — тека з даними за замовчуванням. */
  constructor({ entry, webDir, configFile, dataDir, onChange = () => {} }) {
    this.entry = entry;
    this.webDir = webDir;
    this.configFile = configFile;
    this.defaultDataDir = dataDir;
    this.onChange = onChange;
    this.child = null;
    this.state = 'off'; // off | starting | running | failed
    this.error = '';
    this.log = [];
    this.starting = null;
    this.config = { mode: 'local', port: 3000, data_dir: '' };
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(configFile, 'utf8')).server;
    } catch {}
    Object.assign(this.config, saved);
    // порт ще ніхто не вибирав: під час першого запуску застосунок візьме вільний і запам’ятає його
    this.portChosen = Number.isInteger(saved?.port);
  }

  get dataDir() {
    return this.config.data_dir || this.defaultDataDir;
  }

  status() {
    const port = this.config.port;
    const addresses = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) addresses.push(`http://${a.address}:${port}`);
    }
    return {
      mode: this.config.mode,
      state: this.state,
      error: this.error,
      port,
      url: `http://127.0.0.1:${port}`,
      addresses,
      data_dir: this.dataDir,
      default_data_dir: this.defaultDataDir,
    };
  }

  changed() {
    this.onChange(this.status());
  }

  saveConfig() {
    let all = {};
    try {
      all = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    } catch {}
    all.server = this.config;
    fs.writeFileSync(this.configFile, JSON.stringify(all, null, 2));
  }

  /** Змінити вибір: { mode, port, data_dir }. Сервер тут перезапускається, якщо змінилися порт чи тека. */
  async configure(c = {}) {
    const next = { ...this.config };
    if (['local', 'remote'].includes(c.mode)) next.mode = c.mode;
    if (c.port !== undefined) {
      const port = Number(c.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(tr('Порт — число від 1024 до 65535'));
      next.port = port;
    }
    if (c.data_dir !== undefined) next.data_dir = c.data_dir ? path.resolve(String(c.data_dir)) : '';
    const restart = this.child && (next.port !== this.config.port || next.data_dir !== this.config.data_dir);
    this.config = next;
    this.portChosen = true;
    this.saveConfig();
    if (next.mode !== 'local') await this.stop();
    else if (restart) await this.restart();
    this.changed();
    return this.status();
  }

  addLog(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.log.push(line);
    }
    if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES);
  }

  /**
   * Перший запуск: типовий порт може бути зайнятий (наприклад, сервером для розробки) — тоді взяти наступний вільний.
   * Вибраний порт запам’ятовується: друзі, які ввели адресу цього комп’ютера вручну, знайдуть його й наступного разу.
   */
  async choosePort() {
    if (this.portChosen) return;
    for (let port = this.config.port; port < this.config.port + PORTS; port++) {
      if (!(await portFree(port))) continue;
      this.config.port = port;
      break;
    }
    this.portChosen = true;
    this.saveConfig();
  }

  /** Запустити й дочекатися, поки сервер почне слухати порт (або впаде). */
  start() {
    if (this.state === 'running' && this.child) return Promise.resolve(this.status());
    if (this.starting) return this.starting;
    this.state = 'starting';
    this.error = '';
    this.changed();
    this.starting = this.choosePort().then(() => this.spawn()).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Сам процес сервера: дочекатися, поки він почне слухати порт (або впаде). */
  spawn() {
    return new Promise((resolve) => {
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
      } catch (e) {
        this.state = 'failed';
        this.error = tr`Не вдалося створити теку з даними: ${e.message}`;
        this.changed();
        resolve(this.status());
        return;
      }
      const stderr = [];
      const child = utilityProcess.fork(this.entry, [], {
        serviceName: tr('Здибанка — сервер'),
        stdio: 'pipe',
        execArgv: ['--disable-warning=ExperimentalWarning'],
        // HOST_RESTART: сервер можна перезапустити кодом виходу RESTART (власник очищає профіль)
        // REGISTRATION: це особистий пристрій — хтось інший у мережі не зареєструється тут сам (власник може дозволити в адмінці)
        // PATH: з Homebrew, щоб сервер бачив ffmpeg і тоді, коли застосунок відкрито з Finder (tool-path.mjs)
        // UV_THREADPOOL_SIZE: папки на NAS, підключеному в системі, сервер читає паралельно (стандартних 4 потоків замало)
        env: { REGISTRATION: 'closed', UV_THREADPOOL_SIZE: '16', ZDYBANKA_LANG: lang, ...process.env, PATH: toolPath(), PORT: String(this.config.port), HOST: '0.0.0.0', DATA_DIR: this.dataDir, WEB_DIR: this.webDir, HOST_RESTART: '1' },
      });
      this.child = child;
      this.addLog(tr`— запуск сервера: порт ${this.config.port}, дані: ${this.dataDir}`);
      child.stdout?.on('data', (d) => this.addLog(d));
      child.stderr?.on('data', (d) => {
        this.addLog(d);
        stderr.push(String(d));
      });
      let settled = false;
      let timedOut = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.changed();
        resolve(this.status());
      };
      const timer = setTimeout(() => {
        timedOut = true;
        this.state = 'failed';
        this.error = tr('Сервер не запустився за хвилину. Подробиці — в журналі сервера.');
        child.kill();
        done();
      }, START_TIMEOUT);
      child.on('message', (m) => {
        if (m?.type !== 'ready') return;
        this.state = 'running';
        done();
      });
      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        this.addLog(tr`— сервер зупинився (код ${code})`);
        // власник очистив профіль: сервер стирає дані під час запуску — запускаємо його знову
        if (code === RESTART && settled && !this.stopping) {
          this.addLog(tr('— перезапуск: очищення профілю'));
          this.start();
          return;
        }
        if (this.stopping) {
          this.state = 'off';
        } else if (!timedOut) {
          this.state = 'failed';
          // перший змістовний рядок з помилки сервера, напр. «Порт 3000 уже зайнятий…»
          const why = stderr.join('').split('\n').map((s) => s.trim()).find(Boolean);
          this.error = settled ? tr('Сервер несподівано зупинився.') : why || tr`Сервер не запустився (код ${code}).`;
        }
        if (settled) this.changed();
        done();
      });
    });
  }

  /** Зупинити (сервер сам закриває з’єднання й базу; якщо за 4 с не встиг — зупиняється примусово). */
  async stop() {
    const child = this.child;
    if (!child) {
      if (this.state !== 'off') {
        this.state = 'off';
        this.changed();
      }
      return;
    }
    this.stopping = true;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {}
        resolve();
      }, 4000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      child.kill();
    });
    this.stopping = false;
    this.child = null;
    this.state = 'off';
    this.changed();
  }

  async restart() {
    await this.stop();
    return this.start();
  }
}
