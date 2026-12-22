// Pure functions: no page, no network. Distances in metres, speeds in mph.
const Logic = (() => {
  const RAD = Math.PI / 180, MILE = 1609.344;
  const dist = (a, b) => { const x = (b[1] - a[1]) * RAD * Math.cos((a[0] + b[0]) / 2 * RAD), y = (b[0] - a[0]) * RAD; return Math.hypot(x, y) * 6371000; };
  const bearing = (a, b) => (Math.atan2((b[1] - a[1]) * Math.cos(a[0] * RAD), b[0] - a[0]) / RAD + 360) % 360;
  const turn = (a, b) => Math.abs((a - b + 540) % 360 - 180);
  // nearest point on segment ab to p: distance and fraction
  const onSeg = (p, a, b) => { const k = Math.cos(p[0] * RAD), ax = (a[1] - p[1]) * k, ay = a[0] - p[0], dx = (b[1] - a[1]) * k, dy = b[0] - a[0], l = dx * dx + dy * dy, f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0; return { d: Math.hypot(ax + dx * f, ay + dy * f) * RAD * 6371000, f }; };

  const parseCams = data => {
    const els = data.elements || [], role = {}, out = new Map();
    for (const e of els) if (e.type === 'relation' && e.tags?.type === 'enforcement') for (const m of e.members || []) if (m.role === 'device') role[m.ref] = e.tags;
    for (const e of els) {
      const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon, t = e.tags || {}, r = role[e.id];
      if (lat == null) continue;
      let k = null;
      if (t['surveillance:type'] === 'ALPR') k = /flock/i.test([t.manufacturer, t.brand, t.operator, t.model].join()) ? 'Flock camera' : 'Plate reader';
      else if (t.highway === 'speed_camera' || /maxspeed|average_speed/.test(r?.enforcement || '')) k = 'Speed camera';
      else if (/traffic_signals/.test(r?.enforcement || '')) k = 'Red light camera';
      if (k) out.set(e.type[0] + e.id, { id: e.type[0] + e.id, k, lat, lon, lim: speedOf(t.maxspeed || r?.maxspeed) });
    }
    return [...out.values()];
  };
  const speedOf = s => { const m = /^(\d+(?:\.\d+)?)\s*(mph)?/.exec(s || ''); return m ? Math.round(m[2] ? +m[1] : m[1] / 1.609) : null; };
  // several cameras on one pole or junction become one alert
  const group = cams => { const g = []; for (const c of [...cams].sort((a, b) => a.lat - b.lat)) { let hit = null; for (let i = g.length - 1; i >= 0 && c.lat - g[i].lat < .0012; i--) if (g[i].k === c.k && dist([g[i].lat, g[i].lon], [c.lat, c.lon]) < 50) { hit = g[i]; break; } hit ? hit.ids.push(c.id) : g.push({ ...c, ids: [c.id] }); } return g; };

  const decode = s => { let i = 0, la = 0, lo = 0; const o = [], n = () => { let r = 0, h = 0, b; do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << h; h += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; }; while (i < s.length) { la += n(); lo += n(); o.push([la / 1e6, lo / 1e6]); } return o; };
  const cumulate = l => { const c = [0]; for (let i = 1; i < l.length; i++) c.push(c[i - 1] + dist(l[i - 1], l[i])); return c; };
  // place on a line; when `from` is given only look near it, so loops do not jump
  const project = (line, cum, p, from) => { let b = { d: Infinity, m: 0, i: 0 }; for (let i = 0; i < line.length - 1; i++) { if (from != null && (cum[i + 1] < from - 150 || cum[i] > from + 1500)) continue; const s = onSeg(p, line[i], line[i + 1]); if (s.d < b.d) b = { d: s.d, i, m: cum[i] + (cum[i + 1] - cum[i]) * s.f }; } return b; };
  const alongRoute = (line, cum, groups) => { let s = 90, w = 180, n = -90, e = -180; for (const p of line) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); } return groups.filter(g => g.lat > s - .001 && g.lat < n + .001 && g.lon > w - .001 && g.lon < e + .001).map(g => ({ g, ...project(line, cum, [g.lat, g.lon]) })).filter(h => h.d < 40).sort((a, b) => a.m - b.m); };
  const aheadFree = (p, head, groups, max) => groups.map(g => { const q = [g.lat, g.lon]; if (Math.abs(g.lat - p[0]) > .02 || Math.abs(g.lon - p[1]) > .025) return null; const d = dist(p, q), a = turn(bearing(p, q), head); return d <= max && a < 60 && d * Math.sin(a * RAD) < 55 ? { g, m: d } : null; }).filter(Boolean).sort((a, b) => a.m - b.m);
  const warnAt = mph => Math.max(250, Math.min(1000, mph * .447 * 20));

  // which mapped road are we on
  const matchRoad = (ways, p, head) => { let b = null; for (const w of ways) { if (p[0] < w.b[0] - .0004 || p[0] > w.b[2] + .0004 || p[1] < w.b[1] - .0005 || p[1] > w.b[3] + .0005) continue; for (let i = 0; i < w.g.length - 1; i++) { const s = onSeg(p, w.g[i], w.g[i + 1]); if (s.d > 28) continue; let cost = s.d; if (head != null) { const t = turn(bearing(w.g[i], w.g[i + 1]), head), a = w.one ? t : Math.min(t, 180 - t); if (a > 40) continue; cost += a * .3; } if (!b || cost < b.cost) b = { cost, n: w.n, lim: w.lim }; } } return b; };
  const parseWays = data => (data.elements || []).filter(e => e.type === 'way' && e.geometry).map(e => { const g = e.geometry.map(q => [q.lat, q.lon]), la = g.map(q => q[0]), lo = g.map(q => q[1]); return { n: e.tags?.name || e.tags?.ref || '', lim: speedOf(e.tags?.maxspeed), one: e.tags?.oneway === 'yes', g, b: [Math.min(...la), Math.min(...lo), Math.max(...la), Math.max(...lo)] }; });

  const EVENTS = { brake: ['Hard brake', 7], accel: ['Fast acceleration', 5], speed: ['Speeding', 8], gap: ['Alerts paused, app was closed', 0] };
  const score = t => Math.max(0, 100 - t.ev.reduce((s, e) => s + EVENTS[e.k][1], 0));
  // recent = [[ms, mph], ...]; compares now with one to two and a half seconds ago
  const harsh = recent => { const n = recent.at(-1); for (const r of recent) { const s = (n[0] - r[0]) / 1000; if (s < .9 || s > 2.6) continue; const a = (n[1] - r[1]) / s; if (a <= -8) return 'brake'; if (a >= 7) return 'accel'; } return null; };
  const thin = (pts, max) => pts.length <= max ? pts : Array.from({ length: max }, (_, i) => pts[Math.round(i * (pts.length - 1) / (max - 1))]);
  return { MILE, dist, bearing, turn, parseCams, speedOf, group, decode, cumulate, project, alongRoute, aheadFree, warnAt, matchRoad, parseWays, EVENTS, score, harsh, thin };
})();
if (typeof module !== 'undefined') module.exports = Logic;
