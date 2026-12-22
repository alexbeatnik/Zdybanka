/**
 * Переклад інтерфейсу: чи кожен український текст у коді обгорнуто в tr (чи він у шаблоні html) і чи є в словнику.
 *   npm run i18n             — чого бракує й що зайве (код виходу 1, якщо бракує);
 *   npm run i18n -- --list   — усі ключі з місцями в коді.
 * Рядок, який не є текстом для людини (його порівнюють, зберігають, шукають у файлах), позначають поруч: // i18n-skip
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { ancestor } from 'acorn-walk';
import { translateMarkup } from '../web/js/i18n.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CYR = /[А-Яа-яІіЇїЄєҐґ]/;
const squeeze = (s) => s.trim().replace(/\s+/g, ' ');
const PLURAL = new Set(['pl', 'plural']);

const files = (dir, skip) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (skip.test(p)) return [];
  if (e.isDirectory()) return files(p, skip);
  return /\.(m?js|cjs)$/.test(e.name) ? [p] : [];
});

/** Частини застосунку: у кожної свій словник. */
export const AREAS = {
  web: {
    files: () => files(path.join(root, 'web', 'js'), /[/\\](vendor|locales)$|[/\\](i18n|lang)\.js$/),
    dict: 'web/js/locales/en.js',
  },
  server: {
    // db.js — лише SQL; device-cli, backup і seed — для того, хто працює з кодом, вони поза src
    files: () => [...files(path.join(root, 'server', 'src'), /[/\\](db)\.js$|[/\\]locales$/), path.join(root, 'server', 'index.js')],
    dict: 'server/src/locales/en.js',
  },
  desktop: {
    files: () => ['main.mjs', 'server-host.mjs', 'offline-store.js', 'tool-path.mjs'].map((f) => path.join(root, 'desktop', f)),
    dict: 'desktop/locales/en.mjs',
  },
};

/** Тексти файлу: { keys: [{ key, line }], bare: [{ line, text, start, end, tpl }] } — bare: не обгорнуті. */
export function scan(file) {
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'script' : 'module', locations: true, allowHashBang: true });
  const keys = [];
  const bare = [];
  const skipped = (n) => {
    for (let l = n.loc.start.line - 1; l < n.loc.end.line; l++) if (lines[l].includes('i18n-skip')) return true;
    return false;
  };
  const name = (n) => (n?.type === 'Identifier' ? n.name : '');
  const holes = (quasis) => quasis.map((x) => x.value.cooked).reduce((out, s, i) => `${out}{${i - 1}}${s}`);
  // 'довгий текст ' + 'у два рядки' — один ключ
  const joined = (n) => {
    if (n?.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n?.type !== 'BinaryExpression' || n.operator !== '+') return null;
    const [a, b] = [joined(n.left), joined(n.right)];
    return a === null || b === null ? null : a + b;
  };
  ancestor(ast, {
    Literal(n, _s, anc) {
      if (typeof n.value !== 'string' || !CYR.test(n.value) || skipped(n)) return;
      let at = anc.length - 1;
      while (anc[at - 1]?.type === 'BinaryExpression' && joined(anc[at - 1]) !== null) at--;
      const whole = anc[at];
      const p = anc[at - 1];
      const line = n.loc.start.line;
      if (whole !== n) {
        const first = (x) => (x.type === 'BinaryExpression' ? first(x.left) : x);
        if (first(whole) !== n && CYR.test(first(whole).value)) return; // уже врахували з першим шматком
        if (p.type === 'CallExpression' && name(p.callee) === 'tr') keys.push({ key: squeeze(joined(whole)), line });
        else bare.push({ line, text: src.slice(whole.start, whole.end), start: whole.start, end: whole.end });
        return;
      }
      if (p.type === 'CallExpression' && name(p.callee) === 'tr') keys.push({ key: squeeze(n.value), line });
      else if (p.type === 'CallExpression' && PLURAL.has(name(p.callee))) {
        // три форми — один запис словника
        if (p.arguments[1] === n) keys.push({ key: p.arguments.slice(1, 4).map((a) => a.value).join('|'), line });
      } else bare.push({ line, text: n.raw, start: n.start, end: n.end });
    },
    TemplateLiteral(n, _s, anc) {
      if (!n.quasis.some((x) => CYR.test(x.value.cooked)) || skipped(n)) return;
      const p = anc.at(-2);
      const line = n.loc.start.line;
      const tag = p.type === 'TaggedTemplateExpression' && p.quasi === n ? name(p.tag) : '';
      if (tag === 'tr') keys.push({ key: squeeze(holes(n.quasis)), line });
      else if (tag === 'html') translateMarkup(n.quasis.map((x) => x.value.cooked), (key) => { keys.push({ key, line }); });
      else bare.push({ line, text: src.slice(n.start, n.end), start: n.start, end: n.end, tpl: true });
    },
  });
  return { keys, bare };
}

/** { missing, stale, bare } для частини застосунку. */
export async function check(area) {
  const { dict } = AREAS[area];
  const used = new Map();
  const bare = [];
  for (const f of AREAS[area].files()) {
    const rel = path.relative(root, f);
    const r = scan(f);
    for (const { key, line } of r.keys) if (!used.has(key)) used.set(key, `${rel}:${line}`);
    bare.push(...r.bare.map((b) => `${rel}:${b.line} ${b.text.slice(0, 100)}`));
  }
  const file = path.join(root, dict);
  const en = fs.existsSync(file) ? (await import(pathToFileURL(file).href)).default ?? globalThis.ZDYBANKA_LOCALE : {};
  const slots = (s) => [...new Set(s.match(/\{\d+\}/g) || [])].sort().join();
  return {
    used,
    missing: [...used].filter(([k]) => !Object.hasOwn(en, k)).map(([k, at]) => `${at} ${k}`),
    // у перекладі мають бути ті самі підстановки: інакше зникне ім’я чи число
    broken: [...used].filter(([k]) => Object.hasOwn(en, k) && slots(k) !== slots(en[k])).map(([k, at]) => `${at} ${k} → ${en[k]}`),
    stale: Object.keys(en).filter((k) => !used.has(k)),
    bare,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let bad = 0;
  for (const area of Object.keys(AREAS)) {
    const r = await check(area);
    if (process.argv.includes('--list')) {
      for (const [k, at] of r.used) console.log(`${at}\t${k}`);
      continue;
    }
    console.log(`${area}: ${r.used.size} текстів`);
    for (const [title, list] of [['не обгорнуто в tr', r.bare], ['немає перекладу', r.missing], ['інші підстановки', r.broken]]) {
      if (list.length) console.log(`  ${title} — ${list.length}:\n${list.map((x) => `    ${x}`).join('\n')}`);
      bad += list.length;
    }
    if (r.stale.length) console.log(`  зайве в словнику — ${r.stale.length}:\n${r.stale.map((x) => `    ${x}`).join('\n')}`);
  }
  process.exitCode = bad ? 1 : 0;
}
