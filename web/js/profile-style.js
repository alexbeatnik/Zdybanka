import { tr } from './i18n.js';

// Значення для редактора, API та обміну між пристроями.
export const BACKDROPS = { hills: tr('Карпати'), sea: tr('Море'), night: tr('Зоряна ніч'), dawn: tr('Світанок') };
export const FRAMES = { none: tr('Без рамки'), mint: tr('М’ята'), sunset: tr('Захід сонця'), iris: tr('Ірис') };

export function profileStyle(style) {
  const { backdrop, frame, position } = style || {};
  return {
    backdrop: typeof backdrop === 'string' && Object.hasOwn(BACKDROPS, backdrop) ? backdrop : 'hills',
    frame: typeof frame === 'string' && Object.hasOwn(FRAMES, frame) ? frame : 'none',
    position: Number.isInteger(position) && position >= 0 && position <= 100 ? position : 50,
  };
}
