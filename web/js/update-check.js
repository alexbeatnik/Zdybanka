// Нова версія на GitHub: що порівнювати й який файл кому. Без сторінки й мережі — щоб перевіряти тестами
// (server/test/updates.test.js); саме нагадування — components/updates.js.
const REPO = 'alexbeatnik/Zdybanka';
export const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
export const HOME = `https://github.com/${REPO}`;
export const RELEASES = `${HOME}/releases/`;

const numbers = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''))?.slice(1).map(Number) || null;

/** Чи версія a новіша за b («1.10.0» новіша за «1.9.3»). Незрозуміла версія новішою не буває. */
export function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** Відповідь GitHub → { version, page, files }. Беремо лише адреси з релізів цього репозиторію: інших не відкриваємо. */
export function parseRelease(r) {
  if (!r || r.draft || r.prerelease || !numbers(r.tag_name)) return null;
  const ours = (url) => typeof url === 'string' && url.startsWith(RELEASES);
  return {
    version: r.tag_name.replace(/^v/, ''),
    page: ours(r.html_url) ? r.html_url : RELEASES,
    files: (Array.isArray(r.assets) ? r.assets : []).filter((a) => ours(a.browser_download_url)).map((a) => ({ name: String(a.name), url: a.browser_download_url })),
  };
}

const ARCH = { arm64: /arm64|aarch64/i, x64: /x64|x86_64|amd64/i };
const KIND = { darwin: /\.dmg$/i, win32: /\.exe$/i, android: /android.*\.apk$/i };

/** Файл релізу для цього пристрою; '' — такого немає (тоді показуємо сторінку релізу). pkg — чим поставлено Linux: AppImage чи deb. */
export function fileFor(files, { platform, arch, pkg }) {
  const kind = platform === 'linux' ? (pkg === 'AppImage' ? /\.AppImage$/i : /\.deb$/i) : KIND[platform];
  if (!kind) return '';
  const fit = files.filter((f) => kind.test(f.name));
  // інсталятор для Windows один і без архітектури в назві
  return (fit.find((f) => ARCH[arch]?.test(f.name)) || fit.find((f) => !Object.values(ARCH).some((re) => re.test(f.name))))?.url || '';
}
