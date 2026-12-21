// Готує bundle/ для збирання застосунку (npm run dist): веб-клієнт (../web) і сервер (../server без тестів).
// Під час розробки (npm start) копія не потрібна: застосунок бере їх прямо з ../web і ../server.
// Залежності сервера (express, multer, ws) збирач кладе з node_modules цього пакета.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const out = path.resolve(here, '..', 'bundle');

const skip = (p) => p.endsWith('.DS_Store');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(repo, 'web'), path.join(out, 'web'), { recursive: true, filter: (p) => !skip(p) });
fs.mkdirSync(path.join(out, 'server'), { recursive: true });
fs.cpSync(path.join(repo, 'server', 'src'), path.join(out, 'server', 'src'), { recursive: true, filter: (p) => !skip(p) });
fs.copyFileSync(path.join(repo, 'server', 'index.js'), path.join(out, 'server', 'index.js'));
fs.copyFileSync(path.join(repo, 'package.json'), path.join(out, 'package.json')); // звідси сервер бере версію
console.log(`Веб-клієнт і сервер скопійовано в ${path.relative(process.cwd(), out) || out}`);
