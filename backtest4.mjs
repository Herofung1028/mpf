// 第四輪回測：跌到某個百分比才入市（跌市加碼）有沒有用？
// A. 由一年高位回落 X% 之後的升跌；B. 平時半倉、跌夠 X% 才加到全倉，對比「一直持有相同平均倉位」
// 用法：node backtest4.mjs（由 GitHub Actions 手動啟動）｜node backtest4.mjs selftest
import fs from 'node:fs';

const SELFTEST = process.argv[2] === 'selftest';
const CORR_TH = +(process.env.BT_CORR || 0.9);
const DELAY = Math.max(0, parseInt(process.env.BT_DELAY || '2', 10));
const OUT_DIR = SELFTEST ? 'backtest_selftest' : 'backtest';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DAY = 86400000;
const NON_EQUITY = new Set(['AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK']);
const ALL_SYMS = ['2800.HK', '2833.HK', 'EWH', '2828.HK', '3033.HK', '3067.HK', '2801.HK', 'FXI', 'MCHI', '3188.HK', '2823.HK', 'SPY', 'VTI', 'QQQ', 'VT', 'ACWI', 'URTH', 'EFA', 'EEM', 'VWO', 'VGK', 'EZU', 'AAXJ', '3010.HK', 'AIA', 'EPP', 'VPL', 'EWJ', 'DXJ', 'EWY', 'EWT', 'XLV', 'IXJ', 'XLK', 'AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK'];
const isHkCn = s => /\.HK$|^FXI$|^MCHI$|^EWH$/.test(s);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quant = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const pctU = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 1) => v == null || !isFinite(v) ? '—' : v.toFixed(d);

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
      r.timestamp.forEach((ts, i) => { const c0 = q.close?.[i]; if (!(c0 > 0)) return; rows.push({ date: new Date((ts + off) * 1000).toISOString().slice(0, 10), c: adj[i] > 0 ? adj[i] : c0 }); });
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
  for (let i = 0; i < n; i++) { if (i % 250 === 0) drift = (rnd() - 0.35) * 0.0015; c *= 1 + drift + gauss() * 0.012; rows.push({ date: new Date(t).toISOString().slice(0, 10), c }); t += DAY; while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY; }
  return rows;
}
function check(rows) {
  if (rows.length < 1030) return `數據太短（${rows.length} 日）`;
  for (let i = 1; i < rows.length; i++) { const r = rows[i].c / rows[i - 1].c - 1; if (Math.abs(r) > 0.35) return `數據異常：${rows[i].date} 單日 ${pct(r, 0)}`; }
  return '';
}
const START = 260;
function prepare(rows) {
  const n = rows.length, c = rows.map(r => r.c), dd = new Array(n).fill(0);
  for (let i = 0; i < n; i++) { let hi = 0; for (let k = Math.max(0, i - 251); k <= i; k++) if (c[k] > hi) hi = c[k]; dd[i] = c[i] / hi - 1; } // 由一年高位回落幅度
  return { dates: rows.map(r => r.date), c, dd, n };
}

// ---------- A. 回落 X% 之後 ----------
const LEVELS = [0.10, 0.15, 0.20, 0.30, 0.40];
function events(S, X) {
  const out = []; let armed = true;
  for (let i = START; i < S.n; i++) {
    if (armed && S.dd[i] <= -X) { out.push(i); armed = false; }
    else if (!armed && S.dd[i] >= -X / 2) armed = true; // 回升至跌幅減半才重新計算下一次
  }
  return out;
}
function eventStats(syms, X) {
  const f = { 63: [], 126: [], 252: [] }, base = { 63: [], 126: [], 252: [] }, worse = [], recov = []; let n = 0, noRecov = 0;
  for (const sym of syms) {
    const S = SER.get(sym);
    for (let i = START; i < S.n; i += 5) for (const h of [63, 126, 252]) { const e = i + DELAY; if (e + h < S.n) base[h].push(S.c[e + h] / S.c[e] - 1); }
    for (const i of events(S, X)) {
      const e = i + DELAY; if (e >= S.n) continue; n++;
      for (const h of [63, 126, 252]) if (e + h < S.n) f[h].push(S.c[e + h] / S.c[e] - 1);
      let lo = S.c[e]; for (let k = e; k < Math.min(S.n, e + 252); k++) if (S.c[k] < lo) lo = S.c[k];
      worse.push(lo / S.c[e] - 1);
      const target = S.c[i] / (1 + S.dd[i]); let d = -1; // 回到跌之前的一年高位
      for (let k = e; k < S.n; k++) if (S.c[k] >= target) { d = k - e; break; }
      if (d >= 0) recov.push(d / 21); else if (S.n - e > 504) noRecov++;
    }
  }
  const st = (a, b) => ({ n: a.length, win: a.length ? a.filter(v => v > 0).length / a.length : null, mean: mean(a), bWin: b.filter(v => v > 0).length / b.length, bMean: mean(b) });
  return { n, h63: st(f[63], base[63]), h126: st(f[126], base[126]), h252: st(f[252], base[252]), worseMed: median(worse), worse10: quant(worse, 0.1), recovMed: median(recov), noRecov };
}

// ---------- B. 平時 w0 倉位，回落 X% 加到全倉 ----------
function simulate(S, X, w0) {
  const w = new Float64Array(S.n).fill(w0); let dip = false;
  for (let i = START; i < S.n; i++) { if (!dip && S.dd[i] <= -X) dip = true; else if (dip && S.dd[i] >= -X / 4) dip = false; w[i] = dip ? 1 : w0; }
  return w;
}
function measure(S, w, a, b, fixed = null) {
  let eq = 1, peak = 1, mdd = 0, sw = 0, sumW = 0, cnt = 0;
  for (let t = a + 1; t < b; t++) {
    const k = Math.max(0, t - 1 - DELAY), wt = fixed != null ? fixed : w[k];
    if (fixed == null && k > 0 && w[k] !== w[k - 1]) sw++;
    eq *= 1 + wt * (S.c[t] / S.c[t - 1] - 1); sumW += wt; cnt++;
    if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak;
  }
  const yrs = cnt / 252;
  return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0, mdd, swPerYr: yrs > 0 ? sw / yrs : 0, avgW: cnt ? sumW / cnt : 0 };
}

// ---------- 主程式 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
let symbols = [];
try { const sig = JSON.parse(fs.readFileSync('data/signals.json', 'utf8')); symbols = [...new Set((sig.funds || []).filter(f => f.etf && f.etf.corr >= CORR_TH).map(f => f.etf.symbol))]; } catch (e) {}
let scopeNote = `相似度 ≥ ${(CORR_TH * 100).toFixed(0)}% 的基金所對應的 ${symbols.length} 隻 ETF`;
if (SELFTEST) { symbols = ['SPY', 'VGK', 'EWJ', 'EEM', 'FXI', 'VT', 'EWY', 'AGG', '2800.HK']; scopeNote = '模擬數據（自我測試）'; }
else if (symbols.length < 6) { symbols = ALL_SYMS; scopeNote = `全部 ${symbols.length} 隻 ETF`; }

console.log(`▶ 1. 下載 ${symbols.length} 隻 ETF 的每日價格`);
const SER = new Map(), skipped = [];
for (const [i, sym] of symbols.entries()) {
  try { const rows = SELFTEST ? synthSeries(500 + i * 91) : await fetchYahoo(sym); const bad = check(rows); if (bad) throw new Error(bad);
    SER.set(sym, prepare(rows)); console.log(`  ✔ ${sym}：${rows.length} 個交易日（由 ${rows[0].date}）`);
  } catch (e) { skipped.push(`${sym}（${e.message}）`); console.log(`  ⚠ ${sym} 略過：${e.message}`); }
  if (!SELFTEST) await sleep(300);
}
if (SER.size < 3) { console.log('✘ 可用數據不足'); process.exit(1); }
const allSyms = [...SER.keys()], eqSyms = allSyms.filter(s => !NON_EQUITY.has(s));
const groups = [['股票類 ETF（港股、中國除外）', eqSyms.filter(s => !isHkCn(s))], ['港股及中國股票 ETF', eqSyms.filter(isHkCn)], ['債券及混合資產 ETF', allSyms.filter(s => NON_EQUITY.has(s))]].filter(g => g[1].length >= 2);

console.log('▶ 2. 計算');
const L = [];
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
L.push(`# 第四輪回測報告：跌到某個百分比才入市（${today}）`, '');
L.push(`- 測試範圍：${scopeNote}；成功 ${SER.size} 隻${skipped.length ? '；略過：' + skipped.join('、') : ''}`);
L.push('- 數據：Yahoo 每日經調整收市價，每隻 ETF 用盡其全部歷史');
L.push(`- 「回落 X%」＝收市價比過去一年最高收市價低 X%；訊號後第 ${DELAY} 個交易日收市價成交`, '');

L.push('## A. 由一年高位回落 X% 之後入市，結果如何', '');
L.push('同一次跌市只計第一次觸及；要回升至跌幅減半之後，再跌先計下一次。「對照」＝任何一日入市的平均結果。', '');
const outA = {};
for (const [gname, syms] of groups) {
  L.push(`**${gname}（${syms.length} 隻）**`, '', '| 回落幅度 | 次數 | 3個月後上升比率（對照） | 3個月平均（對照） | 6個月後上升比率（對照） | 6個月平均（對照） | 12個月後上升比率（對照） | 12個月平均（對照） | 入市後一年內再跌（中位數） | 最差一成情況再跌 | 回到高位所需月數（中位數） | 兩年後仍未回到高位 |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  outA[gname] = {};
  for (const X of LEVELS) {
    const e = eventStats(syms, X); outA[gname][X] = e; if (e.n < 3) continue;
    const cell = (h, k) => k === 'win' ? `${pctU(h.win, 0)}（${pctU(h.bWin, 0)}）` : `${pct(h.mean)}（${pct(h.bMean)}）`;
    L.push(`| ${X * 100}% | ${e.n} | ${cell(e.h63, 'win')} | ${cell(e.h63, 'mean')} | ${cell(e.h126, 'win')} | ${cell(e.h126, 'mean')} | ${cell(e.h252, 'win')} | ${cell(e.h252, 'mean')} | ${pct(e.worseMed)} | ${pct(e.worse10)} | ${num(e.recovMed, 0)} | ${e.noRecov} 次 |`);
  }
  L.push('');
}

L.push('## B. 平時半倉，回落 X% 才加到全倉', '');
L.push('做法：平時一半放股票基金、一半放保守基金；由一年高位回落 X% 就全部轉入股票基金，回升至接近高位（跌幅收窄到 X 的四分之一）就轉回一半。', '');
L.push('公平比較：「相同平均倉位」＝一直持有與該策略平均相同比例的股票基金、完全不作買賣。策略要贏過它，才代表「揀時間加碼」本身有價值，而不只是因為持有多了股票。', '');
const outB = {};
for (const [gname, syms] of groups) {
  if (/債券/.test(gname)) continue;
  outB[gname] = {};
  for (const [seg, segName] of [['all', '全期'], ['first', '前半段'], ['second', '後半段']]) {
    L.push(`**${gname}・${segName}（${syms.length} 隻中位數）**`, '', '| 做法 | 年回報 | 最大跌幅 | 平均股票倉位 | 相同平均倉位：年回報 | 相同平均倉位：最大跌幅 | 回報差距 | 贏的 ETF | 每年轉換 |', '|---|---|---|---|---|---|---|---|---|');
    const range = S => { const mid = START + ((S.n - START) >> 1); return seg === 'all' ? [START, S.n] : seg === 'first' ? [START, mid] : [mid, S.n]; };
    const bh = syms.map(s => { const S = SER.get(s), [a, b] = range(S); return measure(S, null, a, b, 1); });
    const half = syms.map(s => { const S = SER.get(s), [a, b] = range(S); return measure(S, null, a, b, 0.5); });
    L.push(`| 全倉長揸 | ${pct(median(bh.map(x => x.cagr)))} | ${pctU(median(bh.map(x => x.mdd)))} | 100% | — | — | — | — | 0 |`);
    L.push(`| 一直半倉 | ${pct(median(half.map(x => x.cagr)))} | ${pctU(median(half.map(x => x.mdd)))} | 50% | — | — | — | — | 0 |`);
    for (const w0 of [0.5, 0]) for (const X of [0.10, 0.15, 0.20, 0.30]) {
      const rs = syms.map(s => { const S = SER.get(s), [a, b] = range(S), w = simulate(S, X, w0), m = measure(S, w, a, b), f = measure(S, null, a, b, m.avgW); return { m, f }; });
      const row = { cagr: median(rs.map(x => x.m.cagr)), mdd: median(rs.map(x => x.m.mdd)), avgW: mean(rs.map(x => x.m.avgW)), fc: median(rs.map(x => x.f.cagr)), fm: median(rs.map(x => x.f.mdd)), diff: median(rs.map(x => x.m.cagr - x.f.cagr)), win: rs.filter(x => x.m.cagr > x.f.cagr).length / rs.length, sw: mean(rs.map(x => x.m.swPerYr)) };
      outB[gname][`${seg}|${w0}|${X}`] = row;
      L.push(`| ${w0 ? '平時半倉' : '平時空倉'}，回落 ${X * 100}% 加到全倉 | ${pct(row.cagr)} | ${pctU(row.mdd)} | ${pctU(row.avgW, 0)} | ${pct(row.fc)} | ${pctU(row.fm)} | ${pct(row.diff)} | ${pctU(row.win, 0)} | ${num(row.sw)} |`);
    }
    L.push('');
  }
}

L.push('## 重要提示', '');
L.push('- 回測只反映過去，不代表將來表現。');
L.push('- 「跌市加碼」最大的風險是跌完再跌：請留意 A 部分「入市後一年內再跌」及「兩年後仍未回到高位」兩欄。');
L.push('- 大跌的次數本身很少（尤其 30% 以上），樣本不足，結果只供參考。');
L.push('- 沒有計算保守基金在半倉期間的回報。', '');

fs.writeFileSync(`${OUT_DIR}/report4.md`, L.join('\n'));
fs.writeFileSync(`${OUT_DIR}/results4.json`, JSON.stringify({ generated: new Date().toISOString(), symbols: allSyms, skipped, A: outA, B: outB }, null, 1) + '\n');
console.log(`✔ 完成：${OUT_DIR}/report4.md、${OUT_DIR}/results4.json`);
