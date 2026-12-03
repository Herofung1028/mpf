// 第三輪回測：成交量有沒有用？
// A. 訊號當日的成交量大細，之後升跌有沒有分別；B. 入市／離場規則加上成交量條件；C. 強弱輪動加上成交量條件
// 用法：node backtest3.mjs（由 GitHub Actions 手動啟動）｜node backtest3.mjs selftest
import fs from 'node:fs';

const SELFTEST = process.argv[2] === 'selftest';
const CORR_TH = +(process.env.BT_CORR || 0.9);
const DELAY = Math.max(0, parseInt(process.env.BT_DELAY || '2', 10));
const OUT_DIR = SELFTEST ? 'backtest_selftest' : 'backtest';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DAY = 86400000;
const NON_EQUITY = new Set(['AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK']);
const ALL_SYMS = ['2800.HK', '2833.HK', 'EWH', '2828.HK', '3033.HK', '3067.HK', '2801.HK', 'FXI', 'MCHI', '3188.HK', '2823.HK', 'SPY', 'VTI', 'QQQ', 'VT', 'ACWI', 'URTH', 'EFA', 'EEM', 'VWO', 'VGK', 'EZU', 'AAXJ', '3010.HK', 'AIA', 'EPP', 'VPL', 'EWJ', 'DXJ', 'EWY', 'EWT', 'XLV', 'IXJ', 'XLK', 'AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const pctU = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 1) => v == null || !isFinite(v) ? '—' : v.toFixed(d);

// ---------- 數據（分段下載每日價及成交量） ----------
async function fetchChunk(symbol, query) {
  let lastErr = '';
  for (const host of ['query1', 'query2']) {
    try {
      const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}&interval=1d&includePrePost=false`;
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      if (!r?.timestamp?.length) throw new Error(j?.chart?.error?.description || '沒有數據');
      const q = r.indicators?.quote?.[0] || {}, adj = r.indicators?.adjclose?.[0]?.adjclose || [], off = r.meta?.gmtoffset ?? 0;
      const rows = [];
      r.timestamp.forEach((ts, i) => { const c0 = q.close?.[i]; if (!(c0 > 0)) return; rows.push({ date: new Date((ts + off) * 1000).toISOString().slice(0, 10), c: adj[i] > 0 ? adj[i] : c0, v: q.volume?.[i] > 0 ? q.volume[i] : 0 }); });
      return rows;
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
async function fetchYahoo(symbol) {
  const now = Math.floor(Date.now() / 1000), Y8 = 8 * 365 * 86400, all = new Map();
  let lastErr = '';
  for (let p2 = now; p2 > Date.UTC(2001, 0, 1) / 1000; p2 -= Y8) {
    try { (await fetchChunk(symbol, `period1=${p2 - Y8}&period2=${p2}`)).forEach(r => all.set(r.date, r)); }
    catch (e) { lastErr = e.message; if (all.size) break; }
    await sleep(250);
  }
  if (!all.size) throw new Error(lastErr || '沒有數據');
  return [...all.values()].sort((a, b) => a.date < b.date ? -1 : 1);
}
function synthSeries(seed, n = 4200) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const rows = []; let c = 100, drift = 0.0004, t = Date.UTC(2006, 0, 3);
  for (let i = 0; i < n; i++) {
    if (i % 250 === 0) drift = (rnd() - 0.35) * 0.0015;
    const r = drift + gauss() * 0.011; c *= 1 + r;
    rows.push({ date: new Date(t).toISOString().slice(0, 10), c, v: Math.round(1e6 * (0.6 + rnd() + Math.abs(r) * 40)) });
    t += DAY; while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY;
  }
  return rows;
}
function check(rows) {
  if (rows.length < 1030) return `數據太短（${rows.length} 日）`;
  for (let i = 1; i < rows.length; i++) { const r = rows[i].c / rows[i - 1].c - 1; if (Math.abs(r) > 0.35) return `數據異常：${rows[i].date} 單日 ${pct(r, 0)}`; }
  if (rows.filter(r => r.v > 0).length < rows.length * 0.9) return '成交量數據不完整';
  return '';
}
function smaArr(v, n) { const out = new Array(v.length).fill(null); let s = 0; for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function prepare(rows) {
  const n = rows.length, c = rows.map(r => r.c), v = rows.map(r => r.v);
  const S = { dates: rows.map(r => r.date), c, v, n, m34: smaArr(c, 34), m200: smaArr(c, 200), v20: smaArr(v, 20), v120: smaArr(v, 120) };
  S.ret = c.map((x, i) => i ? x / c[i - 1] - 1 : 0);
  // OBV（能量潮）：升市日加成交量、跌市日減成交量；與其 200 日平均比較
  const obv = new Array(n).fill(0); for (let i = 1; i < n; i++) obv[i] = obv[i - 1] + Math.sign(S.ret[i]) * v[i];
  S.obv = obv; S.obv200 = smaArr(obv, 200);
  // 50 日升市成交量 ÷ 跌市成交量
  S.udr = new Array(n).fill(null); let up = 0, dn = 0;
  for (let i = 1; i < n; i++) { if (S.ret[i] > 0) up += v[i]; else if (S.ret[i] < 0) dn += v[i]; if (i > 50) { const k = i - 50; if (S.ret[k] > 0) up -= v[k]; else if (S.ret[k] < 0) dn -= v[k]; } if (i >= 50) S.udr[i] = dn > 0 ? up / dn : 2; }
  // 當日成交量 ÷ 之前 20 日平均
  S.vr = v.map((x, i) => i && S.v20[i - 1] > 0 ? x / S.v20[i - 1] : null);
  S.mEnd = S.dates.map((d, i) => i < n - 1 && d.slice(0, 7) !== S.dates[i + 1].slice(0, 7));
  return S;
}

// ============ B. 入市／離場規則 ============
const START = 280;
const RULES = [
  { id: 'BH', label: '長揸不動' },
  { id: 'D200', label: '每日 200 天線（不看成交量；對照）' },
  { id: 'VX', label: '200 天線＋放量跌穿才離場（無放量就等 10 日）' },
  { id: 'VE', label: '200 天線＋放量上升才入市' },
  { id: 'VXE', label: '200 天線＋離場及入市都要放量確認' },
  { id: 'HEAVY', label: '200 天線＋20 日內 3 次放量大跌就提早離場' },
  { id: 'OBV', label: '只看能量潮：OBV 高於其 200 日平均才持有' },
  { id: 'AND', label: '價格及 OBV 都高於 200 日平均才持有' },
  { id: 'OR', label: '價格或 OBV 其中一樣高於 200 日平均就持有' },
  { id: 'UDR', label: '50 日升市成交量多過跌市成交量才持有' },
];
function ruleSignal(S, id) {
  const n = S.n, c = S.c, des = new Uint8Array(n);
  if (id === 'BH') { des.fill(1); return des; }
  const confirmRule = cond => { let pos = 1, streak = 0; for (let i = 200; i < n; i++) { const w = cond(i) ? 1 : 0; streak = w !== pos ? streak + 1 : 0; if (streak >= 3) { pos = w; streak = 0; } des[i] = pos; } return des; };
  if (id === 'OBV') return confirmRule(i => S.obv[i] > S.obv200[i]);
  if (id === 'AND') return confirmRule(i => c[i] > S.m200[i] && S.obv[i] > S.obv200[i]);
  if (id === 'OR') return confirmRule(i => c[i] > S.m200[i] || S.obv[i] > S.obv200[i]);
  if (id === 'UDR') return confirmRule(i => S.udr[i] >= 1);
  const vx = id === 'VX' || id === 'VXE', ve = id === 'VE' || id === 'VXE', heavy = id === 'HEAVY';
  let pos = c[220] > S.m200[220] ? 1 : 0, below = 0, volBreak = false;
  const isHeavyDn = i => S.ret[i] <= -0.01 && S.vr[i] >= 1.5, isVolUp = i => S.ret[i] > 0 && S.vr[i] >= 1.5;
  const countBack = (f, i, w) => { let k = 0; for (let j = Math.max(1, i - w + 1); j <= i; j++) if (f(j)) k++; return k; };
  for (let i = 220; i < n; i++) {
    if (pos) {
      if (c[i] < S.m200[i]) { below++; if (S.ret[i] < 0 && S.vr[i] >= 1.5) volBreak = true; } else { below = 0; volBreak = false; }
      let exit = vx ? ((volBreak && below >= 3) || below >= 10 || c[i] < S.m200[i] * 0.95) : (below >= 3 || c[i] < S.m200[i] * 0.97);
      if (heavy && countBack(isHeavyDn, i, 20) >= 3) exit = true;
      if (exit) { pos = 0; below = 0; volBreak = false; }
    } else {
      let ok = c[i] > S.m200[i] && c[i] > S.m34[i] && S.m34[i] > S.m34[i - 5];
      if (ok && ve) ok = countBack(isVolUp, i, 10) >= 1;
      if (ok && heavy) ok = countBack(isHeavyDn, i, 10) === 0;
      if (ok) pos = 1;
    }
    des[i] = pos;
  }
  return des;
}
function measureDaily(S, des, a, b) {
  let eq = 1, peak = 1, mdd = 0, sw = 0, inDays = 0;
  for (let t = a + 1; t < b; t++) {
    const k = t - 1 - DELAY, held = k >= 0 ? des[k] : 1, prev = k - 1 >= 0 ? des[k - 1] : held;
    if (held !== prev) sw++;
    if (held) { eq *= 1 + S.ret[t]; inDays++; }
    if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak;
  }
  const days = b - a - 1, yrs = days / 252;
  return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0, mdd, swPerYr: yrs > 0 ? sw / yrs : 0, inMkt: days > 0 ? inDays / days : 0 };
}

// ============ C. 強弱輪動 ============
function rotation(U, yms, cfg) {
  const names = [...U.keys()].filter(nm => !NON_EQUITY.has(nm));
  const rets = [], bench = [], months = []; let prev = [], changes = 0;
  for (let k = 12; k < yms.length - 1; k++) {
    const elig = names.filter(nm => { const m = U.get(nm); return m.has(yms[k]) && m.has(yms[k - 12]) && m.has(yms[k - 6]) && m.has(yms[k + 1]); });
    if (elig.length < 6) { if (rets.length) break; else continue; }
    const rec = nm => U.get(nm).get(yms[k]);
    const mom = nm => rec(nm).sig / U.get(nm).get(yms[k - 6]).sig - 1;
    const fwd = nm => U.get(nm).get(yms[k + 1]).exec / rec(nm).exec - 1;
    const cand = elig.filter(nm => !cfg.vf || cfg.vf(rec(nm))).map(nm => ({ nm, s: mom(nm) })).sort((a, b) => b.s - a.s).slice(0, cfg.top);
    const picks = cand.map(x => x.s <= 0 ? '現金' : x.nm); while (picks.length < cfg.top) picks.push('現金');
    rets.push(mean(picks.map(p => p === '現金' ? 0 : fwd(p))));
    bench.push(mean(elig.map(fwd)));
    changes += picks.filter(p => !prev.includes(p)).length / cfg.top; prev = picks; months.push(yms[k + 1]);
  }
  return { rets, bench, months, changes };
}
function statM(rets, a = 0, b = rets.length) {
  let eq = 1, peak = 1, mdd = 0;
  for (let i = a; i < b; i++) { eq *= 1 + rets[i]; if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak; }
  const yrs = (b - a) / 12; return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0, mdd };
}
const VF = [
  { id: 'none', label: '不看成交量（對照）', vf: null },
  { id: 'obv', label: '只揀 OBV 高於其 200 日平均的', vf: r => r.obvOk },
  { id: 'udr', label: '只揀 50 日升市成交量多過跌市的', vf: r => r.udrOk },
  { id: 'exp', label: '只揀近 20 日成交量高過 120 日平均的（成交轉旺）', vf: r => r.expand },
  { id: 'calm', label: '只揀近 20 日成交量低過 120 日平均的（成交平靜）', vf: r => !r.expand },
];

// ---------- 主程式 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
let symbols = [];
try { const sig = JSON.parse(fs.readFileSync('data/signals.json', 'utf8')); symbols = [...new Set((sig.funds || []).filter(f => f.etf && f.etf.corr >= CORR_TH).map(f => f.etf.symbol))]; } catch (e) {}
let scopeNote = `相似度 ≥ ${(CORR_TH * 100).toFixed(0)}% 的基金所對應的 ${symbols.length} 隻 ETF`;
if (SELFTEST) { symbols = ['SPY', 'VGK', 'EWJ', 'EEM', 'FXI', 'VT', 'EWY', 'AGG', '2800.HK']; scopeNote = '模擬數據（自我測試）'; }
else if (symbols.length < 6) { symbols = ALL_SYMS; scopeNote = `全部 ${symbols.length} 隻 ETF`; }

console.log(`▶ 1. 下載 ${symbols.length} 隻 ETF 的每日價格及成交量`);
const SER = new Map(), skipped = [];
for (const [i, sym] of symbols.entries()) {
  try {
    const rows = SELFTEST ? synthSeries(500 + i * 91) : await fetchYahoo(sym);
    const bad = check(rows); if (bad) throw new Error(bad);
    SER.set(sym, prepare(rows)); console.log(`  ✔ ${sym}：${rows.length} 個交易日（由 ${rows[0].date}）`);
  } catch (e) { skipped.push(`${sym}（${e.message}）`); console.log(`  ⚠ ${sym} 略過：${e.message}`); }
  if (!SELFTEST) await sleep(300);
}
if (SER.size < 3) { console.log('✘ 可用數據不足'); process.exit(1); }
const allSyms = [...SER.keys()], eqSyms = allSyms.filter(s => !NON_EQUITY.has(s));

// ----- A. 事件研究 -----
console.log('▶ 2. A 部分：訊號當日成交量與之後升跌');
const HZ = [21, 63, 126];
function eventStudy(syms) {
  const B = {}; const push = (k, h, v) => ((B[k] = B[k] || {})[h] = B[k][h] || []).push(v);
  for (const sym of syms) {
    const S = SER.get(sym);
    for (let i = START; i < S.n; i++) {
      const e = i + DELAY, vr = S.vr[i]; if (vr == null) continue;
      const cls = vr >= 1.5 ? 'H' : vr < 1 ? 'L' : 'M';
      const xdn = S.c[i] < S.m200[i] && S.c[i - 1] >= S.m200[i - 1], xup = S.c[i] > S.m200[i] && S.c[i - 1] <= S.m200[i - 1];
      for (const h of HZ) {
        if (e + h >= S.n) continue;
        const r = S.c[e + h] / S.c[e] - 1;
        push('ALL', h, r);
        if (xdn) { push('XDN', h, r); push('XDN_' + cls, h, r); }
        if (xup) { push('XUP', h, r); push('XUP_' + cls, h, r); }
        if (S.ret[i] <= -0.02) push(vr >= 2 ? 'BIGDN_H' : 'BIGDN_N', h, r);
        if (S.ret[i] >= 0.02) push(vr >= 2 ? 'BIGUP_H' : 'BIGUP_N', h, r);
        if (S.obv200[i] != null) push(S.obv[i] > S.obv200[i] ? 'OBV_UP' : 'OBV_DN', h, r);
        if (S.udr[i] != null) push(S.udr[i] >= 1 ? 'UDR_UP' : 'UDR_DN', h, r);
      }
    }
  }
  const out = {};
  for (const k in B) { out[k] = {}; for (const h of HZ) { const a = B[k][h] || []; out[k][h] = { n: a.length, mean: mean(a), win: a.length ? a.filter(v => v > 0).length / a.length : null }; } }
  return out;
}
const ES_ALL = eventStudy(allSyms), ES_EQ = eventStudy(eqSyms);

// ----- B. 規則 -----
console.log('▶ 3. B 部分：規則加上成交量條件');
const Bres = RULES.map(rule => {
  const per = {};
  for (const [sym, S] of SER) { const des = ruleSignal(S, rule.id), mid = START + ((S.n - START) >> 1);
    per[sym] = { first: measureDaily(S, des, START, mid), second: measureDaily(S, des, mid, S.n), all: measureDaily(S, des, START, S.n) }; }
  return { rule, per };
});
const aggB = (r, seg, syms) => {
  const x = syms.map(s => r.per[s][seg]), b = syms.map(s => Bres[0].per[s][seg]), d = syms.map(s => Bres[1].per[s][seg]);
  return { cagr: median(x.map(v => v.cagr)), mdd: median(x.map(v => v.mdd)), excess: median(x.map((v, i) => v.cagr - b[i].cagr)), vsD200: median(x.map((v, i) => v.cagr - d[i].cagr)),
    sw: mean(x.map(v => v.swPerYr)), inMkt: mean(x.map(v => v.inMkt)), betterThanD200: x.filter((v, i) => v.cagr > d[i].cagr && v.mdd <= d[i].mdd * 1.05).length / syms.length };
};

// ----- C. 輪動 -----
console.log('▶ 4. C 部分：強弱輪動加上成交量條件');
const U = new Map(), ymSet = new Set();
for (const [sym, S] of SER) {
  const m = new Map();
  for (let i = 200; i < S.n; i++) if (S.mEnd[i]) { const ym = S.dates[i].slice(0, 7);
    m.set(ym, { sig: S.c[i], exec: S.c[Math.min(i + DELAY, S.n - 1)], obvOk: S.obv[i] > S.obv200[i], udrOk: S.udr[i] >= 1, expand: S.v120[i] > 0 && S.v20[i] > S.v120[i] }); ymSet.add(ym); }
  U.set(sym, m);
}
const yms = [...ymSet].sort();
const Cres = [];
for (const top of [2, 3]) for (const f of VF) {
  const r = rotation(U, yms, { top, vf: f.vf });
  if (r.rets.length < 36) continue;
  const split = Math.floor(r.rets.length * 0.6);
  Cres.push({ top, f, n: r.rets.length, from: r.months[0], to: r.months[r.months.length - 1], chg: r.changes / (r.rets.length / 12),
    train: statM(r.rets, 0, split), test: statM(r.rets, split), all: statM(r.rets), bAll: statM(r.bench) });
}

// ---------- 報告 ----------
const L = [];
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
L.push(`# 第三輪回測報告：成交量（${today}）`, '');
L.push(`- 測試範圍：${scopeNote}；成功 ${SER.size} 隻${skipped.length ? '；略過：' + skipped.join('、') : ''}`);
L.push('- 數據：Yahoo 每日經調整收市價及成交量，每隻 ETF 用盡其全部歷史');
L.push(`- 成交假設：訊號後第 ${DELAY} 個交易日收市價成交；離場期間回報當作 0%`);
L.push('- 「放量」＝當日成交量是之前 20 日平均的 1.5 倍或以上；「縮量」＝低於 1 倍', '');

L.push('## A. 訊號當日成交量大細，之後升跌有沒有分別', '');
const EVL = [['ALL', '所有日子（對照）'], ['XDN', '跌穿 200 天線（全部）'], ['XDN_H', '跌穿 200 天線・放量'], ['XDN_M', '跌穿 200 天線・成交普通'], ['XDN_L', '跌穿 200 天線・縮量'],
  ['XUP', '升穿 200 天線（全部）'], ['XUP_H', '升穿 200 天線・放量'], ['XUP_M', '升穿 200 天線・成交普通'], ['XUP_L', '升穿 200 天線・縮量'],
  ['BIGDN_H', '單日跌 2% 以上・成交 2 倍以上'], ['BIGDN_N', '單日跌 2% 以上・成交無明顯增加'], ['BIGUP_H', '單日升 2% 以上・成交 2 倍以上'], ['BIGUP_N', '單日升 2% 以上・成交無明顯增加'],
  ['OBV_UP', 'OBV 高於其 200 日平均的日子'], ['OBV_DN', 'OBV 低於其 200 日平均的日子'], ['UDR_UP', '50 日升市成交量較多的日子'], ['UDR_DN', '50 日跌市成交量較多的日子']];
const tableE = (title, ES) => {
  L.push(`**${title}**`, '', '| 情況 | 次數 | 1個月後上升比率 | 1個月平均 | 3個月後上升比率 | 3個月平均 | 6個月後上升比率 | 6個月平均 |', '|---|---|---|---|---|---|---|---|');
  for (const [k, lab] of EVL) { const e = ES[k]; if (!e) continue; L.push(`| ${lab} | ${e[21].n} | ${pctU(e[21].win, 0)} | ${pct(e[21].mean)} | ${pctU(e[63].win, 0)} | ${pct(e[63].mean)} | ${pctU(e[126].win, 0)} | ${pct(e[126].mean)} |`); }
  L.push('');
};
tableE(`所有 ETF（${allSyms.length} 隻）`, ES_ALL);
if (eqSyms.length >= 3) tableE(`只計股票類 ETF（${eqSyms.length} 隻）`, ES_EQ);
L.push('點樣睇：如果成交量有用，「放量跌穿」之後的表現應該明顯差過「縮量跌穿」；「放量升穿」應該明顯好過「縮量升穿」。兩者差不多就代表成交量沒有額外幫助。', '');

L.push('## B. 入市／離場規則加上成交量條件', '');
const tableB = (title, syms, seg) => {
  if (syms.length < 3) return;
  L.push(`**${title}（${syms.length} 隻 ETF 中位數）**`, '', '| 規則 | 年回報 | 最大跌幅 | 對比長揸 | 對比不看成交量 | 每年轉換 | 在市時間 | 回報較高而跌幅不增加的 ETF |', '|---|---|---|---|---|---|---|---|');
  Bres.forEach(r => { const a = aggB(r, seg, syms); L.push(`| ${r.rule.label} | ${pct(a.cagr)} | ${pctU(a.mdd)} | ${pct(a.excess)} | ${r.rule.id === 'BH' || r.rule.id === 'D200' ? '—' : pct(a.vsD200)} | ${num(a.sw)} | ${pctU(a.inMkt, 0)} | ${r.rule.id === 'BH' || r.rule.id === 'D200' ? '—' : pctU(a.betterThanD200, 0)} |`); });
  L.push('');
};
tableB('全期・所有 ETF', allSyms, 'all'); tableB('前半段・所有 ETF', allSyms, 'first'); tableB('後半段・所有 ETF', allSyms, 'second'); tableB('全期・只計股票類 ETF', eqSyms, 'all');

L.push('## C. 強弱輪動加上成交量條件', '');
if (Cres.length) {
  L.push(`基本做法：每月底睇 6 個月升幅，持有最強的股票類 ETF，升幅為負就轉現金。測試期 ${Cres[0].from} 至 ${Cres[0].to}（${Cres[0].n} 個月）；同期平均持有全部：年回報 ${pct(Cres[0].bAll.cagr)}、最大跌幅 ${pctU(Cres[0].bAll.mdd)}。前段＝較早 60% 時間，後段＝最近 40%。`, '');
  L.push('| 持有 | 成交量條件 | 前段（年回報 / 最大跌幅） | 後段 | 全期 | 每年換基金次數 |', '|---|---|---|---|---|---|');
  Cres.forEach(r => L.push(`| ${r.top} 隻 | ${r.f.label} | ${pct(r.train.cagr)} / ${pctU(r.train.mdd)} | ${pct(r.test.cagr)} / ${pctU(r.test.mdd)} | ${pct(r.all.cagr)} / ${pctU(r.all.mdd)} | ${num(r.chg)} |`));
  L.push('');
} else L.push('數據不足，未能測試。', '');

L.push('## 重要提示', '');
L.push('- 回測只反映過去，不代表將來表現。');
L.push('- 成交量是 ETF 的成交量，不是強積金基金的；港股 ETF 與美股 ETF 的成交習慣不同。');
L.push('- 某個成交量條件只在前段或只在後段有效，應視為巧合。', '');

fs.writeFileSync(`${OUT_DIR}/report3.md`, L.join('\n'));
fs.writeFileSync(`${OUT_DIR}/results3.json`, JSON.stringify({ generated: new Date().toISOString(), symbols: allSyms, skipped, eventAll: ES_ALL, eventEquity: ES_EQ,
  rules: Bres.map(r => ({ id: r.rule.id, label: r.rule.label, all: aggB(r, 'all', allSyms), first: aggB(r, 'first', allSyms), second: aggB(r, 'second', allSyms) })),
  rotation: Cres.map(r => ({ top: r.top, filter: r.f.id, train: r.train, test: r.test, all: r.all, chg: r.chg })) }, null, 1) + '\n');
console.log(`✔ 完成：${OUT_DIR}/report3.md、${OUT_DIR}/results3.json`);
