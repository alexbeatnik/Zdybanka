// Для тестів: годинник вузла зсунуто на CLOCK_SHIFT_MS (як на телефоні з неправильним часом).
// Підключається до процесу сервера: NODE_OPTIONS=--import=<цей файл>. Зсуває лише Date у JS.
const shift = Number(process.env.CLOCK_SHIFT_MS || 0);
const RealDate = Date;
const realNow = RealDate.now.bind(RealDate);
class ShiftedDate extends RealDate {
  constructor(...a) {
    if (a.length === 0) super(realNow() + shift);
    else super(...a);
  }
  static now() { return realNow() + shift; }
}
globalThis.Date = ShiftedDate;
