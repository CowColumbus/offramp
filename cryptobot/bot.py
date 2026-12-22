#!/usr/bin/env python3
"""Trend-following crypto bot: backtest on real history, then paper trade live.

No API keys and no real orders: this program cannot spend money.
Python 3.9+ standard library only.

  python3 bot.py fetch      download daily price history
  python3 bot.py backtest   pick settings on old data, score them on newer data
  python3 bot.py paper      make today's decision with fake money (run once a day)
  python3 bot.py status     show the fake-money account
"""
import argparse
import csv
import io
import json
import math
import os
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"
STATE = HERE / "paper_state.json"
LOG = HERE / "paper_log.csv"

COINS = {"BTC": {"archive": "BTCUSDT", "kraken": "XBTUSD"},
         "ETH": {"archive": "ETHUSDT", "kraken": "ETHUSD"}}
ARCHIVE = "https://s3-ap-northeast-1.amazonaws.com/data.binance.vision/data/spot"
KRAKEN = "https://api.kraken.com/0/public"

FEE = 0.004        # 0.40% per trade; check your exchange's current rate
SLIPPAGE = 0.0005  # 0.05% worse than the quoted price
BAND = 0.10        # ignore changes smaller than 10% of a coin's share
VOL_DAYS = 30
SMA_CHOICES = (20, 50, 100, 150, 200)
VOL_CHOICES = (0.4, 0.6, 0.8)
# Settings the backtest picks from TRAIN_START..TEST_START data only.
SMA_DAYS, VOL_TARGET = 50, 0.4
TRAIN_START, TEST_START = "2018-04-01", "2022-01-01"


# ---------- strategy (shared by backtest and paper trading) ----------

def target_weight(closes, sma_days=SMA_DAYS, vol_target=VOL_TARGET):
    """Fraction (0..1) of a coin's share to hold, from completed daily closes.

    Hold only while price is above its moving average; hold less when it is wild.
    """
    if len(closes) < max(sma_days, VOL_DAYS + 1):
        return 0.0
    if closes[-1] <= sum(closes[-sma_days:]) / sma_days:
        return 0.0
    recent = closes[-(VOL_DAYS + 1):]
    rets = [math.log(b / a) for a, b in zip(recent, recent[1:])]
    mean = sum(rets) / len(rets)
    vol = math.sqrt(sum((r - mean) ** 2 for r in rets) / (len(rets) - 1) * 365)
    return min(1.0, vol_target / vol) if vol > 0 else 1.0


def rebalance(cash, units, price, target, fee=FEE, slippage=SLIPPAGE, band=BAND):
    """Trade toward target. Returns (cash, units, dollars_traded), signed + for buy."""
    equity = cash + units * price
    if equity <= 0:
        return cash, units, 0.0
    current = units * price / equity
    if target == current or (target > 0 and abs(target - current) < band):
        return cash, units, 0.0
    delta = (target - current) * equity
    if delta > 0:
        spend = min(delta, cash)
        return cash - spend, units + spend * (1 - fee) / (price * (1 + slippage)), spend
    sold = units if target == 0 else -delta / price
    return cash + sold * price * (1 - slippage) * (1 - fee), units - sold, -sold * price


# ---------- history ----------

def http_get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "paper-bot/1.0"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == 3:
                raise
        except OSError:
            if attempt == 3:
                raise
        time.sleep(2 ** attempt)


def parse_klines(raw):
    """Archive zip -> [(YYYY-MM-DD, open, close)]."""
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        text = z.read(z.namelist()[0]).decode()
    out = []
    for row in csv.reader(io.StringIO(text)):
        if not row or not row[0].isdigit():
            continue
        ts = int(row[0])
        ts /= 1e6 if ts > 1e14 else 1e3  # files from 2025 on use microseconds
        day = datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")
        out.append((day, float(row[1]), float(row[4])))
    return out


def fetch_file(kind, sym, stamp):
    """One archive file, or None if it isn't published."""
    try:
        return parse_klines(http_get(f"{ARCHIVE}/{kind}/klines/{sym}/1d/{sym}-1d-{stamp}.zip"))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
        return None


def fetch_month(sym, first, today):
    got = fetch_file("monthly", sym, first.strftime("%Y-%m"))
    if got is not None:
        return got
    got, d = [], first  # month not bundled yet: use daily files
    while d.month == first.month and d < today:
        got += fetch_file("daily", sym, d) or []
        d += timedelta(days=1)
    return got


def fetch():
    DATA.mkdir(exist_ok=True)
    today = datetime.now(timezone.utc).date()
    months = [date(y, m, 1) for y in range(2017, today.year + 1) for m in range(1, 13)
              if date(2017, 8, 1) <= date(y, m, 1) <= today]
    with ThreadPoolExecutor(8) as pool:
        jobs = {c: [pool.submit(fetch_month, i["archive"], m, today) for m in months]
                for c, i in COINS.items()}
        for coin, futures in jobs.items():
            rows = sorted({b[0]: b for f in futures for b in f.result()}.values())
            with open(DATA / f"{coin}.csv", "w", newline="") as f:
                csv.writer(f).writerows(rows)
            span = (date.fromisoformat(rows[-1][0]) - date.fromisoformat(rows[0][0])).days + 1
            print(f"{coin}: {len(rows)} days, {rows[0][0]} to {rows[-1][0]}, "
                  f"{span - len(rows)} missing")


def load():
    out = {}
    for coin in COINS:
        path = DATA / f"{coin}.csv"
        if not path.exists():
            raise SystemExit("No price history yet. Run: python3 bot.py fetch")
        with open(path) as f:
            out[coin] = [(d, float(o), float(c)) for d, o, c in csv.reader(f)]
    return out


# ---------- backtest ----------

def simulate(bars, start, end, sma_days, vol_target, fee=FEE, hold=False):
    """One coin, $1 start. Decide on yesterday's close, trade at today's open."""
    closes = [b[2] for b in bars]
    cash, units, trades, curve = 1.0, 0.0, 0, []
    for i in range(1, len(bars)):
        day, open_, close = bars[i]
        if not start <= day < end:
            continue
        if hold:
            target = 1.0 if not curve else None
        else:
            target = target_weight(closes[max(0, i - 250):i], sma_days, vol_target)
        if target is not None:
            cash, units, moved = rebalance(cash, units, open_, target, fee)
            trades += moved != 0
        curve.append((day, cash + units * close))
    return curve, trades


def portfolio(data, start, end, sma_days, vol_target, fee=FEE, hold=False):
    """Equal starting money in each coin."""
    runs = [simulate(b, start, end, sma_days, vol_target, fee, hold) for b in data.values()]
    maps = [dict(c) for c, _ in runs]
    days = sorted(set.intersection(*(set(m) for m in maps)))
    return ([(d, sum(m[d] for m in maps) / len(maps)) for d in days],
            sum(t for _, t in runs))


def stats(curve):
    v = [1.0] + [x for _, x in curve]
    rets = [b / a - 1 for a, b in zip(v, v[1:])]
    mean = sum(rets) / len(rets)
    sd = math.sqrt(sum((r - mean) ** 2 for r in rets) / (len(rets) - 1))
    peak, dd = v[0], 0.0
    for x in v:
        peak = max(peak, x)
        dd = min(dd, x / peak - 1)
    return {"total": v[-1] - 1, "cagr": v[-1] ** (365 / len(rets)) - 1,
            "sharpe": mean / sd * math.sqrt(365) if sd else 0.0, "maxdd": dd}


def line(name, s, trades=""):
    print(f"{name:<26}{s['total']:>9.1%}{s['cagr']:>9.1%}{s['maxdd']:>10.1%}"
          f"{s['sharpe']:>8.2f}{trades:>8}")


def backtest():
    data, end = load(), "9999"
    grid = []
    for n in SMA_CHOICES:
        for v in VOL_CHOICES:
            curve, _ = portfolio(data, TRAIN_START, TEST_START, n, v)
            grid.append((stats(curve)["sharpe"], n, v))
    _, n, v = max(grid)
    head = f"{'':<26}{'total':>9}{'per yr':>9}{'worst dip':>10}{'sharpe':>8}{'trades':>8}"
    print(f"Best settings on {TRAIN_START}..{TEST_START}: {n}-day average, {v:.0%} volatility target")
    if (n, v) != (SMA_DAYS, VOL_TARGET):
        print(f"NOTE: bot.py is set to {SMA_DAYS}, {VOL_TARGET:.0%}; paper trading uses those.")
    last = min(b[-1][0] for b in data.values())
    for title, a, b in (("PRACTICE period (settings were picked here, so it flatters the bot)",
                         TRAIN_START, TEST_START),
                        (f"REAL TEST, {TEST_START} to {last} (bot never saw this)", TEST_START, end)):
        print(f"\n{title}\n{head}")
        curve, t = portfolio(data, a, b, n, v)
        line("bot", stats(curve), t)
        line("just buy and hold", stats(portfolio(data, a, b, n, v, hold=True)[0]))
    print("\nReal test year by year (bot / buy and hold)")
    bot = portfolio(data, TEST_START, end, n, v)[0]
    hold = portfolio(data, TEST_START, end, n, v, hold=True)[0]
    pb = ph = 1.0
    for y in sorted({d[:4] for d, _ in bot}):
        eb = [x for d, x in bot if d[:4] == y][-1]
        eh = [x for d, x in hold if d[:4] == y][-1]
        print(f"  {y}  {eb / pb - 1:>7.1%} / {eh / ph - 1:>7.1%}")
        pb, ph = eb, eh
    print(f"\nReal test for every setting (is the pick just luck?)\n{head}")
    for n2 in SMA_CHOICES:
        for v2 in VOL_CHOICES:
            curve, t = portfolio(data, TEST_START, end, n2, v2)
            line(f"{n2}-day, {v2:.0%}" + (" <- picked" if (n2, v2) == (n, v) else ""), stats(curve), t)


# ---------- paper trading ----------

def kraken(path):
    d = json.loads(http_get(f"{KRAKEN}/{path}"))
    if d.get("error"):
        raise RuntimeError(f"Kraken said: {d['error']}")
    return d["result"]


def kraken_closes(pair, now=None):
    """Completed daily closes only; today's candle is still moving."""
    res = kraken(f"OHLC?pair={pair}&interval=1440")
    rows = next(v for k, v in res.items() if k != "last")
    midnight = (int(now or time.time()) // 86400) * 86400
    done = [r for r in rows if int(r[0]) < midnight]
    if not done or midnight - int(done[-1][0]) > 86400:
        raise RuntimeError(f"{pair}: price data is stale, not trading")
    return [float(r[4]) for r in done]


def kraken_price(pair):
    return float(next(iter(kraken(f"Ticker?pair={pair}").values()))["c"][0])


def load_state(start_cash):
    if STATE.exists():
        return json.loads(STATE.read_text())
    share = start_cash / len(COINS)
    return {"start": start_cash, "last_day": None,
            "coins": {c: {"cash": share, "units": 0.0} for c in COINS}}


def save_state(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2))
    os.replace(tmp, STATE)


def show(state, prices):
    total = 0.0
    for c, s in state["coins"].items():
        worth = s["cash"] + s["units"] * prices[c]
        total += worth
        print(f"  {c}: {s['units']:.6f} coins at ${prices[c]:,.2f} + ${s['cash']:,.2f} cash = ${worth:,.2f}")
    print(f"  Fake account: ${total:,.2f} ({total / state['start'] - 1:+.2%} since start)")
    return total


def paper(start_cash):
    state = load_state(start_cash)
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    # Fetch everything first so a network error can't leave a half-made decision.
    prices = {c: kraken_price(i["kraken"]) for c, i in COINS.items()}
    if state["last_day"] == today:
        print(f"Already decided for {today} (UTC). Next decision after midnight UTC.")
        show(state, prices)
        return
    targets = {c: target_weight(kraken_closes(i["kraken"])) for c, i in COINS.items()}
    rows = []
    for c, s in state["coins"].items():
        s["cash"], s["units"], moved = rebalance(s["cash"], s["units"], prices[c], targets[c])
        act = "BUY" if moved > 0 else "SELL" if moved < 0 else "no trade"
        print(f"{today} {c}: want {targets[c]:.0%} invested -> {act}"
              + (f" ${abs(moved):,.2f}" if moved else ""))
        rows.append([today, c, act, f"{abs(moved):.2f}", prices[c], f"{targets[c]:.4f}"])
    total = show(state, prices)
    state["last_day"] = today
    save_state(state)
    new = not LOG.exists()
    with open(LOG, "a", newline="") as f:
        w = csv.writer(f)
        if new:
            w.writerow(["day", "coin", "action", "usd", "price", "target", "account"])
        w.writerows(r + [f"{total:.2f}"] for r in rows)


def status():
    if not STATE.exists():
        raise SystemExit("No fake account yet. Run: python3 bot.py paper")
    show(load_state(0), {c: kraken_price(i["kraken"]) for c, i in COINS.items()})


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("command", choices=["fetch", "backtest", "paper", "status"])
    p.add_argument("--cash", type=float, default=1000, help="starting fake dollars (first paper run)")
    a = p.parse_args()
    if a.cash <= 0:
        p.error("--cash must be more than 0")
    {"fetch": fetch, "backtest": backtest, "status": status,
     "paper": lambda: paper(a.cash)}[a.command]()


if __name__ == "__main__":
    main()
