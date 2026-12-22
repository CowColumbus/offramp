const COINS = { BTC: ['XBTUSD', 'BTC-USD'], ETH: ['ETHUSD', 'ETH-USD'] }, DAY = 86400, KEY = 'paperbot';
const $ = id => document.getElementById(id), usd = n => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const when = (t, o) => new Date(t * 1000).toLocaleString([], o ?? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const nyDay = t => new Date(t * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const gain = (v, base) => { const p = (v / base - 1) * 100; return `<span class="${p < 0 ? 'down' : 'up'}">${p < 0 ? '' : '+'}${p.toFixed(2)}%</span>`; };

function fresh(cash = 1000) { return { cash, start: (Math.floor(Date.now() / 1000 / DAY) + 1) * DAY, days: {} }; }
let state;
try { state = JSON.parse(localStorage.getItem(KEY)); } catch { /* unreadable: start fresh */ }
if (!(state?.start > 0 && state.cash > 0 && state.days)) state = fresh();
const save = () => localStorage.setItem(KEY, JSON.stringify(state));

async function get(url) {
  for (let k = 0; ; k++) {
    try {
      const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (r.ok) return await r.json();
      throw Error(`price site answered ${r.status}`);
    } catch (e) { if (k === 2) throw e; await new Promise(f => setTimeout(f, 800 * 2 ** k)); }
  }
}

async function daily(pair) {
  const j = await get(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=1440`);
  if (j.error?.length) throw Error(j.error[0]);
  const bars = Object.entries(j.result).find(([k]) => k !== 'last')[1].map(r => ({ t: +r[0], o: +r[1], c: +r[4] }));
  if (Date.now() / 1000 - bars.at(-1).t > 2 * DAY) throw Error('prices are out of date');
  if (state.start < bars[0].t + 50 * DAY) throw Error('this run is too old to rebuild; tap Start over');
  return bars;
}

async function fiveMin(product, from, to) {
  const all = new Map();
  for (let a = from; a < to; a += 300 * 300) {
    const b = Math.min(a + 299 * 300, to - 300);
    const rows = await get(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=300&start=${new Date(a * 1000).toISOString()}&end=${new Date(b * 1000).toISOString()}`);
    for (const [t, l, h, o, c] of rows) if (t >= from && t < to) all.set(t, { t, o, h, l, c });
  }
  return [...all.values()].sort((x, y) => x.t - y.t);
}

// One result per coin per New York weekday. Finished days are saved so they load once.
async function tjrTrades(coin, now) {
  const out = [];
  for (let t = state.start + DAY / 2; nyDay(t) <= nyDay(now); t += DAY) {
    const day = nyDay(t), key = `${coin} ${day}`, open = Bot.ny(day, 9, 30), close = Bot.ny(day, 16);
    if ([0, 6].includes(new Date(day + 'T12:00Z').getUTCDay()) || now < open || open < state.start) continue;
    if (!(key in state.days)) {
      const end = Math.min(close, Math.floor(now / 300) * 300);
      const x = Bot.tjrDay(await fiveMin(COINS[coin][1], Bot.ny(day, 0, 0, -1), end), day);
      if (now < close + 600) { if (x) out.push({ coin, ...x }); continue; }
      state.days[key] = x; save();
    }
    if (state.days[key]) out.push({ coin, ...state.days[key] });
  }
  return out;
}

let busy = false;
async function run() {
  if (busy) return;
  busy = true; $('when').textContent = 'Getting prices…';
  try {
    const now = Date.now() / 1000, half = state.cash / 2, mine = state;
    let total = 0, held = 0, calls = '', rows = '', log = [];
    const last = {};
    for (const [c, [pair]] of Object.entries(COINS)) {
      const bars = await daily(pair), r = Bot.trend(bars, state.start, half);
      const today = Math.floor(now / DAY) * DAY, done = bars.filter(b => b.t < today).map(b => b.c);
      const w = Bot.targetWeight(done), avg = done.slice(-Bot.SMA).reduce((a, b) => a + b, 0) / Bot.SMA;
      last[c] = bars.at(-1).c; total += r.value; held += r.held; log.push(...r.trades.map(x => ({ ...x, c })));
      calls += `<p><b>${c}: ${w ? `hold, ${Math.round(w * 100)}% in` : 'stay in cash'}</b><br><span class="m">Yesterday closed at ${usd(done.at(-1))}, ${w ? 'above' : 'not above'} its 50-day average of ${usd(avg)}</span></p>`;
      rows += `<div class="row"><span>${c}<br><span class="m">${usd(last[c])} now</span></span><span>${usd(r.value)}<br><span class="m">${r.units.toFixed(5)} coins, ${usd(r.cash)} cash</span></span></div>`;
    }
    const main = `<p class="big">${usd(total)}</p><p>${gain(total, state.cash)} <span class="m">since ${when(state.start)}</span></p>
      ${now < state.start ? `<p class="m">First decision: ${when(state.start)}</p>` : ''}
      <div class="call"><p class="m">Today's call</p>${calls}</div>
      <h2>Trend bot</h2>${rows}<div class="row"><span>If you had just held both</span><span>${usd(held)} ${gain(held, state.cash)}</span></div>`;
    let side;
    try {
      let val = 0, list = [];
      for (const c of Object.keys(COINS)) { const t = await tjrTrades(c, now); val += Bot.tjrMoney(half, t, last[c]); list.push(...t); }
      list.sort((a, b) => b.t - a.t);
      side = `<div class="row"><span>Account</span><span>${usd(val)} ${gain(val, state.cash)}</span></div>` + (list.slice(0, 20).map(x =>
        `<div class="row"><span>${x.coin} ${x.s > 0 ? 'long' : 'short'}<br><span class="m">${when(x.t)}</span></span><span>${x.exit == null ? 'Open' : (x.exit - x.entry) * x.s > 0 ? 'Price went its way' : 'Price went against it'}<br><span class="m">in ${usd(x.entry)}${x.exit == null ? '' : `, out ${usd(x.exit)}`}</span></span></div>`).join('') || '<p class="m">No trades yet. It looks on weekdays, 9:30 to 11:30 am New York time.</p>');
    } catch (e) { side = `<p class="m">Couldn't update this one: ${e.message}</p>`; }
    if (mine !== state) return;
    log.sort((a, b) => b.t - a.t);
    $('out').innerHTML = main + `<h2>Trend bot trades</h2>` + (log.slice(0, 30).map(x =>
      `<div class="row"><span>${x.side} ${x.c}<br><span class="m">${when(x.t)}</span></span><span>${usd(x.usd)}<br><span class="m">at ${usd(x.price)}</span></span></div>`).join('') || '<p class="m">None yet.</p>')
      + `<h2>TJR-style test account</h2><p class="m" style="margin-bottom:8px">Separate fake money. These rules lost money in testing on 2023 to 2026 prices, so they don't affect the trend bot.</p>${side}`;
    $('when').textContent = `Updated ${when(Date.now() / 1000)}`;
  } catch (e) { $('when').textContent = `Couldn't update: ${e.message}. Check your connection and tap Refresh.`; }
  finally { busy = false; if (!$('out').innerHTML && !$('when').textContent.startsWith("Couldn't")) run(); }
}

$('again').onclick = run;
$('reset').onclick = () => {
  const n = Number(prompt('Start over with how many fake dollars?', state.cash));
  if (n > 0 && n < 1e9) { state = fresh(n); save(); $('out').innerHTML = ''; run(); }
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) run(); });
setInterval(() => { if (!document.hidden) run(); }, 300000);
save(); run();
