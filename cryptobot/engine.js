// Bot rules for the phone page. No network or page code here, so Node can test it.
(root => {
  const FEE = 0.004, SLIP = 0.0005, BAND = 0.10, SMA = 50, VOL_TARGET = 0.4, VOL_DAYS = 30, RISK = 0.01;

  // ---- Trend bot: same rules as bot.py ----
  function targetWeight(closes) {
    if (closes.length < SMA) return 0;
    const avg = closes.slice(-SMA).reduce((a, b) => a + b, 0) / SMA;
    if (closes.at(-1) <= avg) return 0;
    const c = closes.slice(-(VOL_DAYS + 1)), r = c.slice(1).map((x, i) => Math.log(x / c[i]));
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const vol = Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1) * 365);
    return vol > 0 ? Math.min(1, VOL_TARGET / vol) : 1;
  }

  function rebalance(cash, units, price, target) {
    const eq = cash + units * price, cur = eq > 0 ? units * price / eq : 0;
    if (eq <= 0 || target === cur || (target > 0 && Math.abs(target - cur) < BAND)) return { cash, units, moved: 0 };
    const d = (target - cur) * eq;
    if (d > 0) {
      const spend = Math.min(d, cash);
      return { cash: cash - spend, units: units + spend * (1 - FEE) / (price * (1 + SLIP)), moved: spend };
    }
    const sold = target === 0 ? units : -d / price;
    return { cash: cash + sold * price * (1 - SLIP) * (1 - FEE), units: units - sold, moved: -sold * price };
  }

  // bars: [{t: seconds at 00:00 UTC, o, c}], last one may be today's unfinished candle.
  // Each day trades at the open, using only closes from before that day.
  function trend(bars, start, money) {
    let cash = money, units = 0, hold = null;
    const trades = [];
    bars.forEach((b, i) => {
      if (b.t < start) return;
      if (hold === null) hold = money * (1 - FEE) / (b.o * (1 + SLIP));
      const r = rebalance(cash, units, b.o, targetWeight(bars.slice(Math.max(0, i - 250), i).map(x => x.c)));
      cash = r.cash; units = r.units;
      if (r.moved) trades.push({ t: b.t, side: r.moved > 0 ? 'Buy' : 'Sell', usd: Math.abs(r.moved), price: b.o });
    });
    const last = bars.at(-1).c;
    return { cash, units, value: cash + units * last, held: hold === null ? money : hold * last, trades };
  }

  // ---- TJR-style day trade (secondhand rules, one trade a day at most) ----
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  // Seconds for a New York wall-clock time; day is 'YYYY-MM-DD', shift moves it by days.
  function ny(day, h, m = 0, shift = 0) {
    const [y, mo, d] = day.split('-').map(Number), want = Date.UTC(y, mo - 1, d + shift, h, m);
    let t = want;
    for (let k = 0; k < 2; k++) {
      const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, +x.value]));
      t += want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    }
    return t / 1000;
  }

  // B: finished 5-minute candles [{t,o,h,l,c}] covering the day before through 4 pm New York.
  // Returns null, or {s: 1 long / -1 short, t, entry, stop, target, exit?, exitT?}.
  function tjrDay(B, day) {
    const ix = t => { let a = 0, b = B.length; while (a < b) { const m = (a + b) >> 1; B[m].t < t ? a = m + 1 : b = m; } return a; };
    let hi = [], lo = [];
    for (const [a, b] of [[ny(day, 0, 0, -1), ny(day, 0)], [ny(day, 18, 0, -1), ny(day, 3)], [ny(day, 3), ny(day, 8, 30)]]) {
      const s = B.slice(ix(a), ix(b));
      if (s.length > 10) { hi.push(Math.max(...s.map(x => x.h))); lo.push(Math.min(...s.map(x => x.l))); }
    }
    const i0 = ix(ny(day, 9, 30)), cut = ny(day, 11, 30), flat = ny(day, 16), i2 = ix(flat);
    if (!hi.length) return null;
    const pre = B.slice(ix(ny(day, 8, 30)), i0);
    if (pre.length) { // levels already taken before the open are used up
      const mx = Math.max(...pre.map(x => x.h)), mn = Math.min(...pre.map(x => x.l));
      hi = hi.filter(x => x >= mx); lo = lo.filter(x => x <= mn);
    }
    let sw = null, pend = null, pos = null;
    for (let i = i0; i < i2; i++) {
      const b = B[i];
      if (pos) {
        const { s, stop, target } = pos, done = exit => ({ ...pos, exit, exitT: b.t });
        if (s > 0 ? b.l <= stop : b.h >= stop) return done(s > 0 ? Math.min(b.o, stop) : Math.max(b.o, stop));
        if (s > 0 ? b.h >= target : b.l <= target) return done(target);
        if (b.t + 300 >= flat) return done(b.c);
        continue;
      }
      if (b.t >= cut) break;
      if (pend) {
        const { s, entry, stop } = pend;
        if (s > 0 ? b.l <= stop : b.h >= stop) return { ...pend, t: b.t, exit: stop, exitT: b.t };
        if (s > 0 ? b.l <= entry : b.h >= entry) pos = { ...pend, t: b.t };
        continue;
      }
      if (hi.some(x => b.h > x)) { hi = hi.filter(x => b.h <= x); sw = { s: -1, ex: b.h, k: i }; }
      if (lo.some(x => b.l < x)) { lo = lo.filter(x => b.l >= x); sw = { s: 1, ex: b.l, k: i }; }
      if (!sw) continue;
      const s = sw.s;
      sw.ex = s < 0 ? Math.max(sw.ex, b.h) : Math.min(sw.ex, b.l);
      if (i - sw.k > 12) { sw = null; continue; }
      let lv = null; // last confirmed 5-minute swing
      for (let j = i - 2; j > Math.max(i - 40, 2) && lv === null; j--) {
        if (s < 0 && B[j].l < B[j - 1].l && B[j].l <= B[j + 1].l) lv = B[j].l;
        if (s > 0 && B[j].h > B[j - 1].h && B[j].h >= B[j + 1].h) lv = B[j].h;
      }
      if (lv === null || !(s < 0 ? b.c < lv : b.c > lv)) continue;
      let entry = null; // newest fair value gap made since the sweep
      for (let j = i; j > sw.k && entry === null; j--) {
        if (s < 0 && B[j - 2].l > B[j].h) entry = B[j].h;
        if (s > 0 && B[j - 2].h < B[j].l) entry = B[j].l;
      }
      if (entry === null || (entry - sw.ex) * s <= 0) continue;
      pend = { s, entry, stop: sw.ex, target: entry + 2 * (entry - sw.ex) };
    }
    return pos;
  }

  // Risk 1% per trade, never more than the cash in the account.
  function tjrMoney(money, trades, last) {
    return trades.reduce((m, x) => {
      const size = Math.min(RISK / (Math.abs(x.entry - x.stop) / x.entry), 1);
      return m * (1 + size * (x.s * ((x.exit ?? last) - x.entry) / x.entry - 2 * (FEE + SLIP)));
    }, money);
  }

  const api = { targetWeight, rebalance, trend, ny, tjrDay, tjrMoney, SMA };
  if (typeof module !== 'undefined') module.exports = api; else root.Bot = api;
})(globalThis);
