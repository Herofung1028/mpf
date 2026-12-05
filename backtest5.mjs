// 第五輪回測：輪動機制是否真的有效？加入「跌出頭 3 名才換」的緩衝規則比較
// A. 用各公司真實基金價（月底價）；B. 用 ETF（歷史較長，可測試延遲成交及分段表現）
// 用法：node backtest5.mjs（由 GitHub Actions 手動啟動）｜node backtest5.mjs selftest
import fs from 'node:fs';

const SELFTEST = process.argv[2] === 'selftest';
const CORR_TH = +(process.env.BT_CORR || 0.9);
const OUT_DIR = SELFTEST ? 'backtest_selftest' : 'backtest';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DAY = 86400000;
const NON_EQUITY = new Set(['AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK']);
const ALL_SYMS = ['2800.HK', '2833.HK', 'EWH', '2828.HK', '3033.HK', '3067.HK', '2801.HK', 'FXI', 'MCHI', '3188.HK', '2823.HK', 'SPY', 'VTI', 'QQQ', 'VT', 'ACWI', 'URTH', 'EFA', 'EEM', 'VWO', 'VGK', 'EZU', 'AAXJ', '3010.HK', 'AIA', 'EPP', 'VPL', 'EWJ', 'DXJ', 'EWY', 'EWT', 'XLV', 'IXJ', 'XLK'];
const PROVIDER_LABEL = { hangseng: '恒生智選', manulife: '宏利環球精選', hsbc: '滙豐智選', sunlife: '永明彩虹', aia: '友邦精選', haitong: '海通退休金', bocp: '中銀保誠簡易', bct: 'BCT積金之選', fidelity: '富達退休集成', principal: 'BCT 800系列', bea: '東亞集成信託' };
const isEquityFund = name => /equity|index|north america|europe|asia|chinese|china|hang seng|healthcare|tech|japan|pacific|us |u\.s\.|global|korea|taiwan/i.test(name)
  && !/bond|conservative|guaranteed|balanced|stable|growth|age 65|core|retirement|money market|interest|capital preservation/i.test(name);
// 同一市場的判斷（用於「同一市場只取一隻」的測試）
const marketOf = n => /north america|americ|u\.s\.|us equity|united states/i.test(n) ? 'US' : /europe/i.test(n) ? 'EU' : /japan/i.test(n) ? 'JP' : /korea/i.test(n) ? 'KR'
  : /hang seng|hong kong|hk /i.test(n) ? 'HK' : /china|chinese/i.test(n) ? 'CN' : /asia|pacific/i.test(n) ? 'ASIA' : /global|world|international/i.test(n) ? 'GLOBAL' : /health/i.test(n) ? 'HEALTH' : /tech/i.test(n) ? 'TECH' : n;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const pctU = (v, d = 0) => v == null || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 1) => v == null || !isFinite(v) ? '—' : v.toFixed(d);
function readCsv(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = lines.shift().split(',');
  return lines.map(l => { const c = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')); return Object.fromEntries(head.map((h, i) => [h, c[i]])); });
}
const ymAdd = (ym, n) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7);

// ---------- 模擬：U = Map(名稱 → Map(年月 → { sig, exec }))，yms 為連續月份 ----------
// cfg: { top, buf（跌出第幾名才換；等於 top 即無緩衝）, dedupe（同一市場只取一隻）, market(name) }
function simulate(U, yms, cfg, cash, minU = 4) {
  const names = [...U.keys()], L = 6, top = cfg.top;
  const has = (nm, k) => U.get(nm).has(yms[k]);
  const dec = []; // 可以排名的月份
  const rankAt = k => names.filter(nm => has(nm, k) && has(nm, k - L)).map(nm => ({ nm, s: U.get(nm).get(yms[k]).sig / U.get(nm).get(yms[k - L]).sig - 1 })).sort((a, b) => b.s - a.s);
  for (let k = L; k < yms.length; k++) if (rankAt(k).length >= minU) dec.push(k);
  const rets = [], bench = [], months = [], picksLog = []; let held = [], changes = 0;
  for (let i = 0; i < dec.length - 1; i++) {
    const k = dec[i], n = dec[i + 1], m = n - k;
    const r = rankAt(k).filter(x => has(x.nm, n));
    if (r.length < minU) continue;
    const rankOf = new Map(r.map((x, j) => [x.nm, j + 1])), momOf = new Map(r.map(x => [x.nm, x.s]));
    // 保留：仍在頭 buf 名之內、而且升幅為正的持倉
    let keep = held.filter(h => h !== 'CASH' && rankOf.has(h) && rankOf.get(h) <= cfg.buf && momOf.get(h) > 0);
    const mk = nm => cfg.market ? cfg.market(nm) : nm;
    if (cfg.dedupe) { const seen = new Set(); keep = keep.filter(h => !seen.has(mk(h)) && seen.add(mk(h))); }
    const next = keep.slice(0, top);
    for (const x of r) { // 空出的名額：由第 1 名起補入未持有的基金；升幅為負則該名額放保守基金／現金
      if (next.length >= top) break;
      if (next.includes(x.nm)) continue;
      if (cfg.dedupe && next.some(h => h !== 'CASH' && mk(h) === mk(x.nm))) continue;
      next.push(x.s > 0 ? x.nm : 'CASH');
      if (x.s <= 0) while (next.length < top) next.push('CASH');
    }
    while (next.length < top) next.push('CASH');
    changes += next.filter(h => !held.includes(h)).length / top; held = next;
    const fwd = nm => U.get(nm).get(yms[n]).exec / U.get(nm).get(yms[k]).exec - 1;
    const cashRet = cash && cash.has(yms[k]) && cash.has(yms[n]) ? cash.get(yms[n]).exec / cash.get(yms[k]).exec - 1 : 0;
    const split = R => Math.pow(1 + R, 1 / m) - 1;
    const rr = split(mean(next.map(h => h === 'CASH' ? cashRet : fwd(h)))), bb = split(mean(r.map(x => fwd(x.nm))));
    for (let j = 1; j <= m; j++) { rets.push(rr); bench.push(bb); months.push(yms[k + j]); }
    picksLog.push({ ym: yms[k], picks: next });
  }
  return { rets, bench, months, changes, picksLog };
}
function stat(rets) {
  let eq = 1, peak = 1, mdd = 0; for (const r of rets) { eq *= 1 + r; if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak; }
  const yrs = rets.length / 12; return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : null, mdd, pos: rets.length ? rets.filter(r => r > 0).length / rets.length : null, worst: rets.length ? Math.min(...rets) : null };
}
function summarize(sim) {
  const s = stat(sim.rets), b = stat(sim.bench), n = sim.rets.length;
  return { n, from: sim.months[0], to: sim.months[n - 1], cagr: s.cagr, mdd: s.mdd, pos: s.pos, worst: s.worst, bCagr: b.cagr, bMdd: b.mdd, bPos: b.pos,
    beat: n ? sim.rets.filter((r, i) => r > sim.bench[i]).length / n : null, sw: n ? sim.changes / (n / 12) : null };
}
const VARIANTS = [
  { id: 'top2', label: '現行：持有頭 2 名，跌出頭 2 名就換', top: 2, buf: 2 },
  { id: 'buf3', label: '緩衝：持有頭 2 名，跌出頭 3 名才換', top: 2, buf: 3 },
  { id: 'buf4', label: '緩衝：持有頭 2 名，跌出頭 4 名才換', top: 2, buf: 4 },
  { id: 'top2d', label: '現行＋同一市場只取一隻', top: 2, buf: 2, dedupe: true },
  { id: 'buf3d', label: '跌出頭 3 名才換＋同一市場只取一隻', top: 2, buf: 3, dedupe: true },
  { id: 'top1', label: '只持有第 1 名', top: 1, buf: 1 },
  { id: 'top3', label: '持有頭 3 名，跌出頭 3 名就換', top: 3, buf: 3 },
];

// ---------- 數據 ----------
async function fetchChunk(symbol, query) {
  let lastErr = '';
  for (const host of ['query1', 'query2']) {
    try {
      const res = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}&interval=1d&includePrePost=false`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json(), r = j?.chart?.result?.[0];
      if (!r?.timestamp?.length) throw new Error(j?.chart?.error?.description || '沒有數據');
      const q = r.indicators?.quote?.[0] || {}, adj = r.indicators?.adjclose?.[0]?.adjclose || [], off = r.meta?.gmtoffset ?? 0, rows = [];
      r.timestamp.forEach((ts, i) => { const c0 = q.close?.[i]; if (c0 > 0) rows.push({ date: new Date((ts + off) * 1000).toISOString().slice(0, 10), c: adj[i] > 0 ? adj[i] : c0 }); });
      return rows;
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
async function fetchYahoo(symbol) {
  const now = Math.floor(Date.now() / 1000), Y8 = 8 * 365 * 86400, all = new Map(); let lastErr = '';
  for (let p2 = now; p2 > Date.UTC(2001, 0, 1) / 1000; p2 -= Y8) {
    try { (await fetchChunk(symbol, `period1=${p2 - Y8}&period2=${p2}`)).forEach(r => all.set(r.date, r)); } catch (e) { lastErr = e.message; if (all.size) break; }
    await sleep(250);
  }
  if (!all.size) throw new Error(lastErr || '沒有數據');
  return [...all.values()].sort((a, b) => a.date < b.date ? -1 : 1);
}
function synthSeries(seed, n = 4600) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296, g = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const rows = []; let c = 100, drift = 0.0004, t = Date.UTC(2008, 0, 2);
  for (let i = 0; i < n; i++) { if (i % 180 === 0) drift = (rnd() - 0.4) * 0.002; c *= 1 + drift + g() * 0.011; rows.push({ date: new Date(t).toISOString().slice(0, 10), c }); t += DAY; while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY; }
  return rows;
}
const badTick = rows => { for (let i = 1; i < rows.length; i++) if (Math.abs(rows[i].c / rows[i - 1].c - 1) > 0.35) return rows[i].date; return ''; };
const contiguous = set => { const a = [...set].sort(); const out = []; for (let ym = a[0]; ym <= a[a.length - 1]; ym = ymAdd(ym, 1)) out.push(ym); return out; };

fs.mkdirSync(OUT_DIR, { recursive: true });
const L = [];
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
L.push(`# 第五輪回測：輪動機制的實際成效，及「跌出頭 3 名才換」（${today}）`, '');
L.push('- 每月底按 6 個月升幅排名；入選基金升幅為負時，該名額放保守基金（A 部分）或現金（B 部分）。');
L.push('- 「平均持有」＝同一批股票基金每隻平均買入、不作挑選，是最公平的對照。', '');
const HEAD = '| 做法 | 年回報 | 最大跌幅 | 平均持有：年回報 | 平均持有：最大跌幅 | 賺錢月份 | 跑贏平均持有的月份 | 最差單月 | 每年換基金 |';
const SEP = '|---|---|---|---|---|---|---|---|---|';
const rowOf = (label, s) => `| ${label} | ${pct(s.cagr)} | ${pctU(s.mdd)} | ${pct(s.bCagr)} | ${pctU(s.bMdd)} | ${pctU(s.pos)} | ${pctU(s.beat)} | ${pct(s.worst)} | ${num(s.sw)} |`;
const out = { A: {}, B: {} };

// ================= A. 真實基金 =================
console.log('▶ A. 各公司真實基金');
const byProv = new Map();
if (!SELFTEST) {
  const add = (p, f, d, v, daily) => { if (!d || !(v > 0) || /class\s*(b|i|t)\b/i.test(f)) return; p = p || 'hangseng'; if (!byProv.has(p)) byProv.set(p, new Map()); const fm = byProv.get(p); if (!fm.has(f)) fm.set(f, new Map()); const ym = d.slice(0, 7), cur = fm.get(f).get(ym); if (!cur || d > cur.d || (d === cur.d && daily)) fm.get(f).set(ym, { d, sig: v, exec: v }); };
  readCsv('data/monthly.csv').forEach(r => add(r.provider, r.fund, r.date, +r.price, false));
  readCsv('data/daily.csv').forEach(r => add(r.provider, r.fund, r.date, +r.bid, true));
}
const provRes = [];
for (const [prov, all] of byProv) {
  const U = new Map([...all].filter(([n]) => isEquityFund(n)));
  if (U.size < 4) continue;
  const curYm = today.slice(0, 7), yms = contiguous(new Set([...U.values()].flatMap(m => [...m.keys()]))).filter(ym => ym < curYm);
  const cashName = [...all.keys()].find(n => /conservative/i.test(n)), cafName = [...all.keys()].find(n => /core accumulation/i.test(n));
  const res = {};
  for (const v of VARIANTS) { const sim = simulate(U, yms, { ...v, market: marketOf }, cashName ? all.get(cashName) : null); if (sim.rets.length >= 24) res[v.id] = { sum: summarize(sim), sim }; }
  if (!res.top2) continue;
  // 核心累積基金同期
  let caf = null;
  if (cafName) { const m = all.get(cafName), ms = res.top2.sim.months, r = []; ms.forEach(ym => { const p0 = m.get(ymAdd(ym, -1)), p1 = m.get(ym); r.push(p0 && p1 ? p1.exec / p0.exec - 1 : 0); }); caf = stat(r); }
  // 按曆年
  const years = {}; res.top2.sim.months.forEach((ym, i) => { const y = ym.slice(0, 4); (years[y] = years[y] || { r: 1, b: 1, r3: 1 }); years[y].r *= 1 + res.top2.sim.rets[i]; years[y].b *= 1 + res.top2.sim.bench[i]; });
  if (res.buf3) res.buf3.sim.months.forEach((ym, i) => { const y = ym.slice(0, 4); if (years[y]) years[y].r3 *= 1 + res.buf3.sim.rets[i]; });
  provRes.push({ prov, n: U.size, res, caf, years });
}
if (provRes.length) {
  const any = provRes[0].res.top2.sum;
  L.push('## A. 用各公司真實基金價（月底價即日成交；歷史較短）', '');
  L.push(`測試期約 ${any.from} 至 ${any.to}。數字為 ${provRes.length} 間公司的中位數。`, '');
  L.push('### A1. 各種做法比較', '', HEAD, SEP);
  for (const v of VARIANTS) {
    const xs = provRes.map(p => p.res[v.id]?.sum).filter(Boolean); if (!xs.length) continue;
    const med = k => median(xs.map(x => x[k]));
    const s = { cagr: med('cagr'), mdd: med('mdd'), bCagr: med('bCagr'), bMdd: med('bMdd'), pos: med('pos'), beat: med('beat'), worst: med('worst'), sw: mean(xs.map(x => x.sw)) };
    out.A[v.id] = s; L.push(rowOf(v.label, s));
  }
  L.push('', '### A2. 每間公司：現行做法 對 跌出頭 3 名才換', '', '| 公司 | 股票基金數目 | 現行：年回報 / 最大跌幅 / 每年換基金 | 頭 3 名才換：年回報 / 最大跌幅 / 每年換基金 | 平均持有 | 核心累積基金 |', '|---|---|---|---|---|---|');
  provRes.forEach(p => { const a = p.res.top2.sum, b = p.res.buf3?.sum;
    L.push(`| ${PROVIDER_LABEL[p.prov] || p.prov} | ${p.n} | ${pct(a.cagr)} / ${pctU(a.mdd)} / ${num(a.sw)} | ${b ? `${pct(b.cagr)} / ${pctU(b.mdd)} / ${num(b.sw)}` : '—'} | ${pct(a.bCagr)} / ${pctU(a.bMdd)} | ${p.caf ? `${pct(p.caf.cagr)} / ${pctU(p.caf.mdd)}` : '—'} |`); });
  const ys = [...new Set(provRes.flatMap(p => Object.keys(p.years)))].sort();
  L.push('', '### A3. 逐年表現（各公司中位數）', '', '跟足名單每年的回報，與平均持有比較。輪動並非年年都贏。', '', '| 年份 | 現行輪動 | 頭 3 名才換 | 平均持有 | 現行跑贏的公司 |', '|---|---|---|---|---|');
  ys.forEach(y => { const xs = provRes.filter(p => p.years[y]); L.push(`| ${y} | ${pct(median(xs.map(p => p.years[y].r - 1)))} | ${pct(median(xs.map(p => p.years[y].r3 - 1)))} | ${pct(median(xs.map(p => p.years[y].b - 1)))} | ${xs.filter(p => p.years[y].r > p.years[y].b).length}／${xs.length} |`); });
  L.push('', '（首尾兩個年份可能不足 12 個月。）', '');
} else L.push('## A. 真實基金', '', SELFTEST ? '自我測試不包括此部分。' : '未能從 data/monthly.csv 取得足夠數據。', '');

// ================= B. ETF =================
console.log('▶ B. ETF（歷史較長）');
let symbols = [];
try { const sig = JSON.parse(fs.readFileSync('data/signals.json', 'utf8')); symbols = [...new Set((sig.funds || []).filter(f => f.etf && f.etf.corr >= CORR_TH).map(f => f.etf.symbol))].filter(s => !NON_EQUITY.has(s)); } catch (e) {}
if (SELFTEST) symbols = ['SPY', 'VGK', 'EWJ', 'EEM', 'FXI', 'VT', 'EWY', '2800.HK', 'AAXJ'];
else if (symbols.length < 6) symbols = ALL_SYMS;
const SER = new Map(), skipped = [];
for (const [i, sym] of symbols.entries()) {
  try { const rows = SELFTEST ? synthSeries(300 + i * 57) : await fetchYahoo(sym); if (rows.length < 1000) throw new Error(`數據太短（${rows.length} 日）`); const bad = badTick(rows); if (bad) throw new Error(`數據異常（${bad}）`); SER.set(sym, rows); console.log(`  ✔ ${sym}：由 ${rows[0].date}`); }
  catch (e) { skipped.push(`${sym}（${e.message}）`); console.log(`  ⚠ ${sym} 略過：${e.message}`); }
  if (!SELFTEST) await sleep(300);
}
function etfUniverse(delay) {
  const U = new Map(), ymSet = new Set();
  for (const [sym, rows] of SER) { const m = new Map(); for (let i = 0; i < rows.length - 1; i++) if (rows[i].date.slice(0, 7) !== rows[i + 1].date.slice(0, 7)) { const ym = rows[i].date.slice(0, 7); m.set(ym, { sig: rows[i].c, exec: rows[Math.min(i + delay, rows.length - 1)].c }); ymSet.add(ym); } U.set(sym, m); }
  return { U, yms: contiguous(ymSet) };
}
if (SER.size >= 6) {
  const base = etfUniverse(2);
  L.push('## B. 用 ETF 代替基金（歷史較長）', '', `共 ${SER.size} 隻股票類 ETF${skipped.length ? `；略過：${skipped.join('、')}` : ''}。訊號後第 2 個交易日成交（另有註明除外）。`, '');
  L.push('### B1. 各種做法比較', '', HEAD, SEP);
  const sims = {};
  for (const v of VARIANTS.filter(v => !v.dedupe)) { const sim = simulate(base.U, base.yms, v, null, 6); sims[v.id] = sim; const s = summarize(sim); out.B[v.id] = s; L.push(rowOf(v.label, s)); }
  L.push('', `測試期 ${out.B.top2.from} 至 ${out.B.top2.to}（${out.B.top2.n} 個月）。`, '');
  L.push('### B2. 遲幾日才轉換，成績差多少', '', '現實中收到通知再轉換會有延遲。以下比較月底後第幾個交易日才成交。', '', '| 成交延遲 | 現行：年回報 / 最大跌幅 | 頭 3 名才換：年回報 / 最大跌幅 | 平均持有：年回報 |', '|---|---|---|---|');
  for (const d of [0, 2, 5, 10, 15]) { const u = etfUniverse(d), a = summarize(simulate(u.U, u.yms, VARIANTS[0], null, 6)), b = summarize(simulate(u.U, u.yms, VARIANTS[1], null, 6)); L.push(`| 月底後第 ${d} 個交易日 | ${pct(a.cagr)} / ${pctU(a.mdd)} | ${pct(b.cagr)} / ${pctU(b.mdd)} | ${pct(a.bCagr)} |`); }
  L.push('', '### B3. 分段表現（每 5 年一段）', '', '如果成績只集中在某一段時間，代表方法並不穩定。', '', '| 時段 | 現行輪動 年回報 | 頭 3 名才換 年回報 | 平均持有 年回報 | 現行：最大跌幅 | 平均持有：最大跌幅 |', '|---|---|---|---|---|---|');
  const s2 = sims.top2, s3 = sims.buf3, y0 = +s2.months[0].slice(0, 4), y1 = +s2.months[s2.months.length - 1].slice(0, 4);
  for (let y = Math.floor(y0 / 5) * 5; y <= y1; y += 5) {
    const idx = s2.months.map((ym, i) => (+ym.slice(0, 4) >= y && +ym.slice(0, 4) < y + 5) ? i : -1).filter(i => i >= 0); if (idx.length < 12) continue;
    const a = stat(idx.map(i => s2.rets[i])), b = stat(idx.map(i => s2.bench[i]));
    const idx3 = s3.months.map((ym, i) => (+ym.slice(0, 4) >= y && +ym.slice(0, 4) < y + 5) ? i : -1).filter(i => i >= 0), c = stat(idx3.map(i => s3.rets[i]));
    L.push(`| ${y}–${Math.min(y + 4, y1)} | ${pct(a.cagr)} | ${pct(c.cagr)} | ${pct(b.cagr)} | ${pctU(a.mdd)} | ${pctU(b.mdd)} |`);
  }
  L.push('', '### B4. 拿走表現最好的一隻 ETF 之後', '', '如果成績主要靠某一隻 ETF，拿走它之後優勢會消失。', '', '| 範圍 | 現行輪動 年回報 | 頭 3 名才換 年回報 | 平均持有 年回報 |', '|---|---|---|---|');
  const totalRet = sym => { const r = SER.get(sym); return r[r.length - 1].c / r[Math.max(0, r.length - 2520)].c; };
  const best = [...SER.keys()].sort((a, b) => totalRet(b) - totalRet(a))[0];
  const U2 = new Map([...base.U].filter(([k]) => k !== best)), a2 = summarize(simulate(U2, base.yms, VARIANTS[0], null, 6)), b2 = summarize(simulate(U2, base.yms, VARIANTS[1], null, 6));
  L.push(`| 全部 ETF | ${pct(out.B.top2.cagr)} | ${pct(out.B.buf3.cagr)} | ${pct(out.B.top2.bCagr)} |`, `| 拿走 ${best}（近 10 年升幅最大） | ${pct(a2.cagr)} | ${pct(b2.cagr)} | ${pct(a2.bCagr)} |`, '');
}

L.push('## 重要提示', '');
L.push('- 回測只反映過去，不代表將來表現。');
L.push('- A 部分的基金歷史只有數年，而且假設月底價即日成交，結果會比實際樂觀；B2 顯示延遲成交的影響。');
L.push('- 做法之間相差少於約 1 個百分點，應視為沒有分別。', '');
fs.writeFileSync(`${OUT_DIR}/report5.md`, L.join('\n'));
fs.writeFileSync(`${OUT_DIR}/results5.json`, JSON.stringify({ generated: new Date().toISOString(), A: out.A, B: out.B, providers: provRes.map(p => ({ provider: p.prov, n: p.n, caf: p.caf, years: p.years, res: Object.fromEntries(Object.entries(p.res).map(([k, v]) => [k, v.sum])) })) }, null, 1) + '\n');
console.log(`✔ 完成：${OUT_DIR}/report5.md`);
