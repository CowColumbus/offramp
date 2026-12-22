import json
import random
import tempfile
import time
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

import bot


def fake_bars(n=500, seed=1):
    r, p, out = random.Random(seed), 100.0, []
    for i in range(n):
        o = p
        p *= 1 + r.gauss(0.001, 0.03)
        out.append((str(date(2020, 1, 1) + timedelta(days=i)), o, p))
    return out


class Strategy(unittest.TestCase):
    def test_flat_when_falling_or_short_history(self):
        self.assertEqual(bot.target_weight([200 - i for i in range(100)]), 0)
        self.assertEqual(bot.target_weight([1, 2, 3]), 0)

    def test_weight_stays_between_0_and_1(self):
        closes = [b[2] for b in fake_bars()]
        ws = [bot.target_weight(closes[:i]) for i in range(1, len(closes))]
        self.assertTrue(all(0 <= w <= 1 for w in ws))
        self.assertTrue(any(w > 0 for w in ws))


class Trading(unittest.TestCase):
    def test_round_trip_costs_fees_and_slippage(self):
        cash, units, _ = bot.rebalance(1000, 0, 50, 1.0)
        self.assertAlmostEqual(cash, 0)
        cash, units, _ = bot.rebalance(cash, units, 50, 0.0)
        self.assertEqual(units, 0)
        self.assertAlmostEqual(cash, 1000 * 0.996 ** 2 * 0.9995 / 1.0005)

    def test_never_overspends_or_shorts(self):
        r, cash, units = random.Random(2), 1000.0, 0.0
        for _ in range(2000):
            cash, units, _ = bot.rebalance(cash, units, r.uniform(10, 100), r.random())
            self.assertGreaterEqual(cash, -1e-9)
            self.assertGreaterEqual(units, -1e-9)

    def test_small_changes_ignored(self):
        self.assertEqual(bot.rebalance(500, 5, 100, 0.55), (500, 5, 0.0))


class Backtest(unittest.TestCase):
    def test_no_peeking_at_the_future(self):
        bars = fake_bars()
        full, _ = bot.simulate(bars, "2020", "9999", 50, 0.4)
        changed = bars[:300] + [(d, o * 9, c * 9) for d, o, c in bars[300:]]
        other, _ = bot.simulate(changed, "2020", "9999", 50, 0.4)
        self.assertEqual(full[:299], other[:299])
        # a wild close today must not change the trade made at today's open
        d, o, c = bars[300]
        a, _ = bot.simulate(bars[:300] + [(d, o, o)], "2020", "9999", 50, 0.4)
        b, _ = bot.simulate(bars[:300] + [(d, o, o * 3)], "2020", "9999", 50, 0.4)
        self.assertEqual(a[:-1], b[:-1])
        self.assertGreaterEqual(b[-1][1], a[-1][1])

    def test_max_drawdown(self):
        s = bot.stats([("a", 2.0), ("b", 1.0), ("c", 3.0)])
        self.assertAlmostEqual(s["maxdd"], -0.5)
        self.assertAlmostEqual(s["total"], 2.0)


class Paper(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name)
        self.midnight = int(time.time()) // 86400 * 86400
        self.price = 160.0
        for name, val in (("STATE", d / "s.json"), ("LOG", d / "l.csv"), ("http_get", self.fake)):
            p = mock.patch.object(bot, name, val)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("builtins.print")
        p.start()
        self.addCleanup(p.stop)

    def fake(self, url):
        if "Ticker" in url:
            return json.dumps({"error": [], "result": {"X": {"c": [str(self.price), "1"]}}}).encode()
        rows = [[self.midnight - 86400 * (60 - i), "0", "0", "0", str(100 + i), "0", "0", 1]
                for i in range(60)]
        rows.append([self.midnight, "0", "0", "0", "1", "0", "0", 1])  # today's unfinished candle
        return json.dumps({"error": [], "result": {"X": rows, "last": 1}}).encode()

    def test_buys_once_per_day(self):
        bot.paper(1000)
        first = bot.STATE.read_text()
        self.assertGreater(json.loads(first)["coins"]["BTC"]["units"], 0)
        bot.paper(1000)
        self.assertEqual(first, bot.STATE.read_text())
        self.assertEqual(len(bot.LOG.read_text().splitlines()), 3)

    def test_unfinished_candle_dropped(self):
        self.assertEqual(bot.kraken_closes("X")[-1], 159.0)

    def test_stale_or_failed_data_changes_nothing(self):
        self.midnight -= 5 * 86400
        with self.assertRaises(RuntimeError):
            bot.paper(1000)
        self.assertFalse(bot.STATE.exists())


if __name__ == "__main__":
    unittest.main()
