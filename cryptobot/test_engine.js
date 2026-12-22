// node --test cryptobot/test_engine.js
const test = require('node:test'), assert = require('node:assert'), B = require('./engine.js');
test('New York times follow daylight saving', () => {
  assert.equal(B.ny('2026-01-15', 9, 30), Date.UTC(2026, 0, 15, 14, 30) / 1000);
  assert.equal(B.ny('2026-07-15', 9, 30), Date.UTC(2026, 6, 15, 13, 30) / 1000);
  assert.equal(B.ny('2026-03-08', 18, 0, -1), Date.UTC(2026, 2, 7, 23) / 1000);
});
test('trend bot: later prices never change earlier trades', () => {
  const bars = Array.from({ length: 200 }, (_, i) => ({ t: i * 86400, o: 100 + i + 9 * Math.sin(i), c: 100 + i + 9 * Math.sin(i + 1) }));
  const a = B.trend(bars, 60 * 86400, 500), b = B.trend(bars.slice(0, 120), 60 * 86400, 500);
  assert.ok(b.trades.length > 0);
  assert.deepEqual(a.trades.slice(0, b.trades.length), b.trades);
});
test('stays in cash when falling', () => assert.equal(B.targetWeight(Array.from({ length: 90 }, (_, i) => 200 - i)), 0));
test('TJR account risks about 1% plus costs, never more than its cash', () => {
  assert.ok(Math.abs(B.tjrMoney(100, [{ s: 1, entry: 100, stop: 95, exit: 95 }]) - (100 - 1 - 0.2 * 0.9)) < 1e-9);
  assert.ok(B.tjrMoney(100, [{ s: -1, entry: 100, stop: 100.1, exit: 100.1 }]) > 98.9);
});
