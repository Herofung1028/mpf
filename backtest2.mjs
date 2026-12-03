// 第二輪回測：A. 其他入市／離場規則（最長歷史，包括 2008 年）；B. 強弱輪動（每月轉去最強的基金）
// 用法：node backtest2.mjs（由 GitHub Actions 手動啟動）｜node backtest2.mjs selftest（模擬數據自我測試）
// 環境變數：BT_RANGE（預設 max）、BT_CORR（預設 0.9）、BT_DELAY（預設 2）
import fs from 'node:fs';

const SELFTEST = process.argv[2] === 'selftest';
const RANGE = process.env.BT_RANGE || 'max';
const CORR_TH = +(process.env.BT_CORR || 0.9);
const DELAY = Math.max(0, parseInt(process.env.BT_DELAY || '2', 10));
const OUT_DIR = SELFTEST ? 'backtest_selftest' : 'backtest';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DAY = 86400000;

const POOL = [
  ['2800.HK', '盈富基金'], ['2833.HK', '恒生指數ETF'], ['EWH', 'iShares MSCI香港'], ['2828.HK', '恒生中國企業ETF'], ['3033.HK', '南方東英恒生科技'],
  ['3067.HK', 'iShares恒生科技'], ['2801.HK', 'iShares核心MSCI中國'], ['FXI', 'iShares中國大型股'], ['MCHI', 'iShares MSCI中國'], ['3188.HK', '華夏滬深300'],
  ['2823.HK', 'iShares富時A50'], ['SPY', '標普500 ETF'], ['VTI', '美國全市場 ETF'], ['QQQ', '納斯達克100 ETF'], ['VT', '全世界股票 ETF'], ['ACWI', 'MSCI全球 ETF'],
  ['URTH', 'MSCI世界(已發展) ETF'], ['EFA', 'MSCI歐澳遠東 ETF'], ['EEM', 'MSCI新興市場 ETF'], ['VWO', '新興市場 ETF'], ['VGK', '富時歐洲 ETF'], ['EZU', 'MSCI歐元區 ETF'],
  ['AAXJ', 'MSCI亞洲(日本除外) ETF'], ['3010.HK', 'iShares核心MSCI亞洲除日本'], ['AIA', 'iShares亞洲50'], ['EPP', 'MSCI太平洋(日本除外) ETF'], ['VPL', '太平洋 ETF'],
  ['EWJ', 'MSCI日本 ETF'], ['DXJ', '日本(對沖匯率) ETF'], ['EWY', 'MSCI韓國 ETF'], ['EWT', 'MSCI台灣 ETF'], ['XLV', '醫療保健 ETF'], ['IXJ', '環球醫療保健 ETF'], ['XLK', '科技行業 ETF'],
  ['AGG', '美國綜合債券 ETF'], ['BND', '美國總體債券 ETF'], ['BNDX', '國際債券(對沖) ETF'], ['BWX', '國際國債 ETF'], ['IGOV', '國際國債(已發展) ETF'], ['LQD', '投資級公司債 ETF'],
  ['EMB', '新興市場美元債 ETF'], ['TLT', '20年以上美國國債 ETF'], ['2819.HK', 'ABF香港創富債券'], ['AOA', '進取配置 80/20 ETF'], ['AOR', '增長配置 60/40 ETF'], ['AOM', '溫和配置 40/60 ETF'], ['AOK', '保守配置 30/70 ETF'],
];
const NAME = new Map(POOL);
const NON_EQUITY = new Set(['AGG', 'BND', 'BNDX', 'BWX', 'IGOV', 'LQD', 'EMB', 'TLT', '2819.HK', 'AOA', 'AOR', 'AOM', 'AOK']);
const PROVIDER_LABEL = { hangseng: '恒生智選', manulife: '宏利環球精選', hsbc: '滙豐智選', sunlife: '永明彩虹', aia: '友邦精選', haitong: '海通退休金', bocp: '中銀保誠簡易', bct: 'BCT積金之選', fidelity: '富達退休集成', principal: 'BCT 800系列', bea: '東亞集成信託' };
const isEquityFund = name => /equity|index|north america|europe|asia|chinese|china|hang seng|healthcare|tech|japan|pacific|us |u\.s\.|global|korea|taiwan/i.test(name)
  && !/bond|conservative|guaranteed|balanced|stable|growth|age 65|core|retirement|money market|interest|capital preservation/i.test(name);

// ---------- 小工具 ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const pctU = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 1) => v == null || !isFinite(v) ? '—' : v.toFixed(d);
function readCsv(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = lines.shift().split(',');
  return lines.map(l => {
    const c = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    return Object.fromEntries(head.map((h, i) => [h, c[i]]));
  });
}

// ---------- 數據 ----------
// Yahoo 對 range=max 會自動改為每月數據，所以改為分段（每段 8 年）下載每日數據再合併
async function fetchYahoo(symbol, range) {
  if (range !== 'max') return fetchYahooChunk(symbol, `range=${range}`);
  const now = Math.floor(Date.now() / 1000), Y8 = 8 * 365 * 86400, all = new Map();
  let lastErr = '';
  for (let p2 = now; p2 > Date.UTC(2001, 0, 1) / 1000; p2 -= Y8) {
    try { (await fetchYahooChunk(symbol, `period1=${p2 - Y8}&period2=${p2}`)).forEach(r => all.set(r.date, r)); }
    catch (e) { lastErr = e.message; if (all.size) break; } // 已到上市日期之前
    await sleep(250);
  }
  if (!all.size) throw new Error(lastErr || '沒有數據');
  const rows = [...all.values()].sort((a, b) => a.date < b.date ? -1 : 1);
  // 確認真的是每日數據（相鄰兩個價的日期差距中位數應為 1 日）
  const gaps = rows.slice(1).map((r, i) => (Date.parse(r.date) - Date.parse(rows[i].date)) / 86400000).sort((a, b) => a - b);
  if (gaps.length && gaps[gaps.length >> 1] > 4) throw new Error('取得的不是每日數據');
  return rows;
}
async function fetchYahooChunk(symbol, query) {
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
      return rows.sort((a, b) => a.date < b.date ? -1 : 1);
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
function synthSeries(seed, n = 4200) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const rows = []; let c = 100, drift = 0.0004, t = Date.UTC(2006, 0, 3);
  for (let i = 0; i < n; i++) {
    if (i % 250 === 0) drift = (rnd() - 0.35) * 0.0015;
    c *= 1 + drift + gauss() * 0.011;
    rows.push({ date: new Date(t).toISOString().slice(0, 10), c });
    t += DAY; while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY;
  }
  return rows;
}
// 數據檢查：單日升跌超過 35% 視為數據錯誤（例如未調整的拆股），整隻剔除
function sane(rows) { for (let i = 1; i < rows.length; i++) { const r = rows[i].c / rows[i - 1].c - 1; if (Math.abs(r) > 0.35) return `${rows[i].date} 單日 ${pct(r, 0)}`; } return ''; }

function smaArr(v, n) { const out = new Array(v.length).fill(null); let s = 0; for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function prepare(rows) {
  const S = { dates: rows.map(r => r.date), t: rows.map(r => Date.parse(r.date + 'T00:00:00Z')), c: rows.map(r => r.c), n: rows.length, ma: {} };
  for (const n of [34, 50, 200]) S.ma[n] = smaArr(S.c, n);
  S.mEnd = S.dates.map((d, i) => i < S.n - 1 && d.slice(0, 7) !== S.dates[i + 1].slice(0, 7));
  const wk = t => Math.floor((t / DAY + 3) / 7);
  S.wEnd = S.t.map((t, i) => i < S.n - 1 && wk(t) !== wk(S.t[i + 1]));
  return S;
}

// ============ A. 入市／離場規則 ============
const START = 280; // 約 13 個月，確保所有規則都有足夠數據
const RULES = [
  { id: 'BH', label: '長揸不動' },
  { id: 'D200', label: '每日 200 天線（跌穿 3 日離場；第一輪的做法）' },
  { id: 'BAND', label: '200 天線緩衝帶（高 2% 入、低 3% 走）' },
  { id: 'GC', label: '50／200 天線黃金交叉、死亡交叉' },
  { id: 'M10', label: '月底檢查：高於 10 個月平均線才持有' },
  { id: 'M12', label: '月底檢查：過去 12 個月有升才持有' },
  { id: 'M10or12', label: '月底檢查：上面兩項符合其中一項就持有' },
  { id: 'WMACD', label: '週線 MACD 柱狀為正才持有' },
  { id: 'DON', label: '創 6 個月新高入、創 3 個月新低走' },
  { id: 'D200h', label: '每日 200 天線，但只轉走一半', half: 'D200' },
  { id: 'M10h', label: '月底 10 個月線，但只轉走一半', half: 'M10' },
  { id: 'M10or12h', label: '月底兩項其一，但只轉走一半', half: 'M10or12' },
];
function ruleSignal(S, id) {
  const n = S.n, c = S.c, des = new Uint8Array(n), m200 = S.ma[200], m50 = S.ma[50], m34 = S.ma[34];
  if (id === 'BH') { des.fill(1); return des; }
  let pos = 1;
  if (id === 'D200') {
    pos = c[220] > m200[220] ? 1 : 0; let below = 0;
    for (let i = 220; i < n; i++) {
      if (pos) { below = c[i] < m200[i] ? below + 1 : 0; if (below >= 3 || c[i] < m200[i] * 0.97) { pos = 0; below = 0; } }
      else if (c[i] > m200[i] && c[i] > m34[i] && m34[i] > m34[i - 5]) pos = 1;
      des[i] = pos;
    }
  } else if (id === 'BAND') {
    pos = c[200] > m200[200] ? 1 : 0;
    for (let i = 200; i < n; i++) { if (pos && c[i] < m200[i] * 0.97) pos = 0; else if (!pos && c[i] > m200[i] * 1.02) pos = 1; des[i] = pos; }
  } else if (id === 'GC') {
    for (let i = 200; i < n; i++) des[i] = m50[i] > m200[i] ? 1 : 0;
  } else if (id === 'M10' || id === 'M12' || id === 'M10or12') {
    const mc = [];
    for (let i = 0; i < n; i++) {
      if (S.mEnd[i]) {
        mc.push(c[i]);
        const a = mc.length >= 10 ? c[i] > mean(mc.slice(-10)) : true, b = mc.length >= 13 ? c[i] > mc[mc.length - 13] : true;
        pos = id === 'M10' ? +a : id === 'M12' ? +b : +(a || b);
      }
      des[i] = pos;
    }
  } else if (id === 'WMACD') {
    let e12 = null, e26 = null, sig = null, w = 0;
    for (let i = 0; i < n; i++) {
      if (S.wEnd[i]) {
        w++; e12 = e12 == null ? c[i] : c[i] * 2 / 13 + e12 * 11 / 13; e26 = e26 == null ? c[i] : c[i] * 2 / 27 + e26 * 25 / 27;
        const macd = e12 - e26; sig = sig == null ? macd : macd * 0.2 + sig * 0.8;
        if (w >= 35) pos = macd - sig > 0 ? 1 : 0;
      }
      des[i] = pos;
    }
  } else if (id === 'DON') {
    pos = c[200] > m200[200] ? 1 : 0;
    for (let i = 126; i < n; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let k = i - 125; k <= i; k++) if (c[k] > hi) hi = c[k];
      for (let k = i - 62; k <= i; k++) if (c[k] < lo) lo = c[k];
      if (c[i] >= hi) pos = 1; else if (c[i] <= lo) pos = 0;
      des[i] = pos;
    }
  }
  return des;
}
function measureDaily(S, des, a, b, wOut = 0) {
  let eq = 1, peak = 1, mdd = 0, sw = 0, inDays = 0;
  for (let t = a + 1; t < b; t++) {
    const k = t - 1 - DELAY, held = k >= 0 ? des[k] : 1, prev = k - 1 >= 0 ? des[k - 1] : held;
    if (held !== prev) sw++;
    eq *= 1 + (held ? 1 : wOut) * (S.c[t] / S.c[t - 1] - 1);
    if (held) inDays++;
    if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak;
  }
  const days = b - a - 1, yrs = days / 252;
  return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0, mdd, swPerYr: yrs > 0 ? sw / yrs : 0, inMkt: days > 0 ? inDays / days : 0 };
}

// ============ B. 強弱輪動 ============
// U: Map(名稱 → Map(年月 → { sig, exec }))；sig 用來計強弱，exec 是實際成交價
function rotation(U, yms, cfg, cash, minU) {
  const names = [...U.keys()].filter(cfg.filter || (() => true));
  const rets = [], bench = [], months = []; let prev = [], changes = 0;
  for (let k = 12; k < yms.length - 1; k++) {
    const elig = names.filter(nm => { const m = U.get(nm); return m.has(yms[k]) && m.has(yms[k - 12]) && m.has(yms[k - 6]) && m.has(yms[k - 3]) && m.has(yms[k + 1]); });
    if (elig.length < minU) { if (rets.length) break; else continue; }
    const mom = (nm, L) => U.get(nm).get(yms[k]).sig / U.get(nm).get(yms[k - L]).sig - 1;
    const score = nm => cfg.look === 'blend' ? (mom(nm, 3) + mom(nm, 6) + mom(nm, 12)) / 3 : mom(nm, cfg.look);
    const fwd = nm => U.get(nm).get(yms[k + 1]).exec / U.get(nm).get(yms[k]).exec - 1;
    const cashRet = cash && cash.has(yms[k]) && cash.has(yms[k + 1]) ? cash.get(yms[k + 1]).exec / cash.get(yms[k]).exec - 1 : 0;
    const ranked = elig.map(nm => ({ nm, s: score(nm) })).sort((a, b) => b.s - a.s).slice(0, cfg.top);
    const picks = ranked.map(x => cfg.abs && x.s <= 0 ? '現金' : x.nm);
    rets.push(mean(picks.map(p => p === '現金' ? cashRet : fwd(p))));
    bench.push(mean(elig.map(fwd)));
    changes += picks.filter(p => !prev.includes(p)).length / cfg.top; prev = picks;
    months.push(yms[k + 1]);
  }
  return { rets, bench, months, changes };
}
function statM(rets, a = 0, b = rets.length) {
  let eq = 1, peak = 1, mdd = 0;
  for (let i = a; i < b; i++) { eq *= 1 + rets[i]; if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak; }
  const yrs = (b - a) / 12;
  return { cagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0, mdd, calmar: mdd > 0.005 ? (Math.pow(eq, 1 / yrs) - 1) / mdd : 0 };
}
const ROT_GRID = [];
for (const scope of ['equity', 'all']) for (const look of [3, 6, 12, 'blend']) for (const top of [1, 2, 3]) for (const abs of [false, true])
  ROT_GRID.push({ id: `${scope}|${look}|${top}|${abs ? 1 : 0}`, scope, look, top, abs,
    label: `${scope === 'equity' ? '只揀股票類' : '所有類別'}，睇${look === 'blend' ? ' 3／6／12 個月平均' : ' ' + look + ' 個月'}升幅，持有最強 ${top} 隻${abs ? '，升幅為負就轉去保守基金' : ''}` });
const ROT_DEFAULT = ['equity|6|2|1', 'equity|blend|2|1', 'equity|12|1|1', 'all|6|2|1', 'equity|6|2|0'];

// ---------- 主程式 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
let matchedFunds = [];
try {
  const sig = JSON.parse(fs.readFileSync('data/signals.json', 'utf8'));
  matchedFunds = (sig.funds || []).filter(f => f.etf && f.etf.corr >= CORR_TH).map(f => ({ provider: f.provider, name: f.name, symbol: f.etf.symbol }));
} catch (e) {}
let symbols = [...new Set(matchedFunds.map(f => f.symbol))];
let scopeNote = `相似度 ≥ ${(CORR_TH * 100).toFixed(0)}% 的基金所對應的 ${symbols.length} 隻 ETF`;
if (SELFTEST) { symbols = ['SPY', 'VGK', 'EWJ', 'EEM', 'FXI', 'VT', 'AGG', 'AOM', '2800.HK']; scopeNote = '模擬數據（自我測試）'; }
else if (symbols.length < 6) { symbols = POOL.map(p => p[0]); scopeNote = `全部 ${symbols.length} 隻 ETF（未能從 data/signals.json 取得足夠配對）`; }

console.log(`▶ 1. 下載 ${symbols.length} 隻 ETF 的每日數據（${RANGE}）`);
const SER = new Map(), skipped = [];
for (const [i, sym] of symbols.entries()) {
  try {
    const rows = SELFTEST ? synthSeries(500 + i * 91) : await fetchYahoo(sym, RANGE);
    if (rows.length < START + 750) throw new Error(`數據太短（${rows.length} 日）`);
    const bad = sane(rows); if (bad) throw new Error('數據異常：' + bad);
    SER.set(sym, prepare(rows));
    console.log(`  ✔ ${sym}：${rows.length} 個交易日（由 ${rows[0].date}）`);
  } catch (e) { skipped.push(`${sym}（${e.message}）`); console.log(`  ⚠ ${sym} 略過：${e.message}`); }
  if (!SELFTEST) await sleep(400);
}
if (SER.size < 3) { console.log('✘ 可用數據不足'); process.exit(1); }

// ----- A -----
console.log('▶ 2. A 部分：入市／離場規則');
const A = RULES.map(rule => {
  const per = {};
  for (const [sym, S] of SER) {
    const des = ruleSignal(S, rule.half || rule.id), wOut = rule.half ? 0.5 : 0, mid = START + ((S.n - START) >> 1);
    per[sym] = { first: measureDaily(S, des, START, mid, wOut), second: measureDaily(S, des, mid, S.n, wOut), all: measureDaily(S, des, START, S.n, wOut) };
  }
  return { rule, per };
});
const A_BH = A[0];
const aggA = (r, seg, syms) => {
  const x = syms.map(s => r.per[s][seg]), b = syms.map(s => A_BH.per[s][seg]);
  return { cagr: median(x.map(v => v.cagr)), mdd: median(x.map(v => v.mdd)), excess: median(x.map((v, i) => v.cagr - b[i].cagr)), sw: mean(x.map(v => v.swPerYr)), inMkt: mean(x.map(v => v.inMkt)),
    beatRet: x.filter((v, i) => v.cagr >= b[i].cagr).length / syms.length, beatDd: x.filter((v, i) => v.mdd < b[i].mdd).length / syms.length };
};
const allSyms = [...SER.keys()];
const oldSyms = allSyms.filter(s => SER.get(s).dates[0] < '2007-07-01');
const eqSyms = allSyms.filter(s => !NON_EQUITY.has(s));
const hkcn = allSyms.filter(s => /\.HK$|^FXI$|^MCHI$|^EWH$/.test(s) && !NON_EQUITY.has(s));

// ----- B1：ETF 輪動（歷史較長） -----
console.log('▶ 3. B 部分：強弱輪動');
function etfUniverse() {
  const U = new Map(), ymSet = new Set();
  for (const [sym, S] of SER) {
    const m = new Map();
    for (let i = 0; i < S.n; i++) if (S.mEnd[i]) { const ym = S.dates[i].slice(0, 7); m.set(ym, { sig: S.c[i], exec: S.c[Math.min(i + DELAY, S.n - 1)] }); ymSet.add(ym); }
    U.set(sym, m);
  }
  return { U, yms: [...ymSet].sort() };
}
function runRotation(U, yms, cash, minU, eqFilter) {
  return ROT_GRID.map(cfg => {
    const r = rotation(U, yms, { ...cfg, filter: cfg.scope === 'equity' ? eqFilter : null }, cash, minU);
    if (r.rets.length < 36) return null;
    const split = Math.floor(r.rets.length * 0.6);
    return { cfg, n: r.rets.length, from: r.months[0], to: r.months[r.months.length - 1], chgPerYr: r.changes / (r.rets.length / 12),
      train: statM(r.rets, 0, split), test: statM(r.rets, split), all: statM(r.rets),
      bTrain: statM(r.bench, 0, split), bTest: statM(r.bench, split), bAll: statM(r.bench) };
  }).filter(Boolean);
}
const EU = etfUniverse();
const B1 = runRotation(EU.U, EU.yms, null, 6, nm => !NON_EQUITY.has(nm));
const b1Top = [...B1].sort((a, b) => b.train.calmar - a.train.calmar).slice(0, 5);

// ----- B2：各受託人自己的基金輪動（用基金自己的月底價） -----
const B2 = []; // { provider, results[], caf }
if (!SELFTEST) {
  const byProv = new Map();
  const add = (p, f, d, v, daily) => {
    if (!d || !(v > 0) || /class\s*(b|i|t)\b/i.test(f)) return; // 同一基金的其他收費類別只取一個
    p = p || 'hangseng';
    if (!byProv.has(p)) byProv.set(p, new Map());
    const fm = byProv.get(p); if (!fm.has(f)) fm.set(f, new Map());
    const ym = d.slice(0, 7), cur = fm.get(f).get(ym);
    if (!cur || d > cur.d || (d === cur.d && daily)) fm.get(f).set(ym, { d, sig: v, exec: v });
  };
  readCsv('data/monthly.csv').forEach(r => add(r.provider, r.fund, r.date, +r.price, false));
  readCsv('data/daily.csv').forEach(r => add(r.provider, r.fund, r.date, +r.bid, true));
  for (const [prov, U] of byProv) {
    const yms = [...new Set([...U.values()].flatMap(m => [...m.keys()]))].sort();
    yms.pop(); // 最新一個月未完結
    const cashName = [...U.keys()].find(n => /conservative/i.test(n)), cafName = [...U.keys()].find(n => /core accumulation/i.test(n));
    const results = runRotation(U, yms, cashName ? U.get(cashName) : null, 4, isEquityFund);
    if (!results.length) continue;
    let caf = null;
    if (cafName) { const m = U.get(cafName), r0 = results[0], rets = []; const i0 = yms.indexOf(r0.from) - 1;
      for (let k = i0; k < yms.length - 1 && rets.length < r0.n; k++) rets.push(m.has(yms[k]) && m.has(yms[k + 1]) ? m.get(yms[k + 1]).exec / m.get(yms[k]).exec - 1 : 0);
      const split = Math.floor(rets.length * 0.6); caf = { train: statM(rets, 0, split), test: statM(rets, split), all: statM(rets) }; }
    B2.push({ provider: prov, results, caf, cashName, funds: U.size });
  }
}
const aggB2 = id => {
  const rs = B2.map(p => ({ p, r: p.results.find(x => x.cfg.id === id) })).filter(x => x.r);
  if (!rs.length) return null;
  const f = (seg, key) => median(rs.map(x => x.r[seg][key]));
  return { n: rs.length, chg: mean(rs.map(x => x.r.chgPerYr)),
    train: { cagr: f('train', 'cagr'), mdd: f('train', 'mdd'), calmar: f('train', 'calmar') }, test: { cagr: f('test', 'cagr'), mdd: f('test', 'mdd') }, all: { cagr: f('all', 'cagr'), mdd: f('all', 'mdd') },
    bTrain: { cagr: f('bTrain', 'cagr'), mdd: f('bTrain', 'mdd') }, bTest: { cagr: f('bTest', 'cagr'), mdd: f('bTest', 'mdd') }, bAll: { cagr: f('bAll', 'cagr'), mdd: f('bAll', 'mdd') },
    beatTest: rs.filter(x => x.r.test.cagr >= x.r.bTest.cagr).length, beatDdTest: rs.filter(x => x.r.test.mdd < x.r.bTest.mdd).length };
};
const b2Agg = ROT_GRID.map(c => ({ cfg: c, a: aggB2(c.id) })).filter(x => x.a);
const b2Top = [...b2Agg].sort((a, b) => b.a.train.calmar - a.a.train.calmar).slice(0, 5);

// ---------- 報告 ----------
const L = [];
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
L.push(`# 第二輪回測報告（${today}）`, '');
L.push(`- 測試範圍：${scopeNote}；成功 ${SER.size} 隻${skipped.length ? '；略過：' + skipped.join('、') : ''}`);
L.push(`- 數據：Yahoo 每日經調整收市價，每隻 ETF 用盡其全部歷史（${RANGE}）`);
L.push(`- 成交假設：訊號後第 ${DELAY} 個交易日收市價成交；離場期間回報當作 0%（B2 部分用該受託人的保守基金實際回報）`);
L.push('- 所有規則都用常見的標準參數，沒有為了成績而調校', '');

L.push('## A. 入市／離場規則比較', '');
const tableA = (title, syms, seg) => {
  if (syms.length < 3) return;
  L.push(`**${title}（${syms.length} 隻 ETF 中位數）**`, '', '| 規則 | 年回報 | 最大跌幅 | 對比長揸 | 每年轉換 | 在市時間 | 贏長揸 | 跌幅較小 |', '|---|---|---|---|---|---|---|---|');
  A.forEach(r => { const a = aggA(r, seg, syms); L.push(`| ${r.rule.label} | ${pct(a.cagr)} | ${pctU(a.mdd)} | ${pct(a.excess)} | ${num(a.sw)} | ${pctU(a.inMkt, 0)} | ${pctU(a.beatRet, 0)} | ${pctU(a.beatDd, 0)} |`); });
  L.push('');
};
tableA('全期・所有 ETF', allSyms, 'all');
tableA('全期・只計 2007 年中以前已上市的 ETF（包括 2008 年金融海嘯）', oldSyms, 'all');
tableA('前半段・所有 ETF', allSyms, 'first');
tableA('後半段・所有 ETF', allSyms, 'second');
tableA('全期・只計股票類 ETF', eqSyms, 'all');
tableA('全期・港股及中國股票 ETF', hkcn, 'all');

L.push('## B1. 強弱輪動：用 ETF 代替基金（歷史較長）', '');
if (B1.length) {
  L.push(`每個月底按過去升幅排名，下個月持有最強的幾隻。測試期：${B1[0].from} 至 ${B1[0].to}（${B1[0].n} 個月）。「平均持有」＝同一批 ETF 每隻平均買入、不作挑選。前段＝較早的 60% 時間，後段＝最近 40%。`, '');
  const rowB = r => `| ${r.cfg.label} | ${pct(r.train.cagr)} / ${pctU(r.train.mdd)} | ${pct(r.bTrain.cagr)} / ${pctU(r.bTrain.mdd)} | ${pct(r.test.cagr)} / ${pctU(r.test.mdd)} | ${pct(r.bTest.cagr)} / ${pctU(r.bTest.mdd)} | ${num(r.chgPerYr)} |`;
  const HB = ['| 做法 | 前段：輪動（年回報 / 最大跌幅） | 前段：平均持有 | 後段：輪動 | 後段：平均持有 | 每年換基金次數 |', '|---|---|---|---|---|---|'];
  L.push('**預設組合**', '', ...HB, ...ROT_DEFAULT.map(id => B1.find(r => r.cfg.id === id)).filter(Boolean).map(rowB), '');
  L.push('**前段成績最好的 5 個組合，及其後段表現**', '', ...HB, ...b1Top.map(rowB), '');
  const beat = B1.filter(r => r.test.cagr >= r.bTest.cagr).length, beatDd = B1.filter(r => r.test.mdd < r.bTest.mdd).length;
  L.push(`全部 ${B1.length} 個組合中，後段有 ${beat} 個年回報不低於平均持有，${beatDd} 個最大跌幅較小。`, '');
  const eff = (title, key) => { const vals = [...new Set(B1.map(r => r.cfg[key]))];
    L.push(`**${title}（全期平均）**`, '', '| 數值 | 年回報 | 最大跌幅 | 每年換基金次數 |', '|---|---|---|---|');
    vals.forEach(v => { const g = B1.filter(r => r.cfg[key] === v); L.push(`| ${key === 'abs' ? (v ? '有' : '無') : key === 'scope' ? (v === 'equity' ? '只揀股票類' : '所有類別') : key === 'look' ? (v === 'blend' ? '3／6／12 平均' : v + ' 個月') : v + ' 隻'} | ${pct(mean(g.map(r => r.all.cagr)))} | ${pctU(mean(g.map(r => r.all.mdd)))} | ${num(mean(g.map(r => r.chgPerYr)))} |`); });
    L.push(''); };
  eff('睇幾長時間的升幅', 'look'); eff('持有幾多隻', 'top'); eff('升幅為負時轉去保守基金', 'abs'); eff('揀選範圍', 'scope');
} else L.push('數據不足，未能測試。', '');

L.push('## B2. 強弱輪動：用各受託人自己的基金', '');
if (b2Agg.length) {
  const any = B2[0].results[0];
  L.push(`用基金自己的月底價，在同一間受託人之內輪動；離場時用該受託人的保守基金實際回報。測試期約 ${any.from} 至 ${any.to}（${any.n} 個月，歷史較短，結果只供參考）。月底價當日成交屬理想化假設，實際會遲一至兩日。數字為 ${B2.length} 間受託人的中位數。`, '');
  const rowC = x => `| ${x.cfg.label} | ${pct(x.a.train.cagr)} / ${pctU(x.a.train.mdd)} | ${pct(x.a.bTrain.cagr)} / ${pctU(x.a.bTrain.mdd)} | ${pct(x.a.test.cagr)} / ${pctU(x.a.test.mdd)} | ${pct(x.a.bTest.cagr)} / ${pctU(x.a.bTest.mdd)} | ${x.a.beatTest}/${x.a.n} | ${num(x.a.chg)} |`;
  const HC = ['| 做法 | 前段：輪動（年回報 / 最大跌幅） | 前段：平均持有 | 後段：輪動 | 後段：平均持有 | 後段贏平均持有的受託人 | 每年換基金次數 |', '|---|---|---|---|---|---|---|'];
  L.push('**預設組合**', '', ...HC, ...ROT_DEFAULT.map(id => b2Agg.find(x => x.cfg.id === id)).filter(Boolean).map(rowC), '');
  L.push('**前段成績最好的 5 個組合，及其後段表現**', '', ...HC, ...b2Top.map(rowC), '');
  const showId = b2Agg.find(x => x.cfg.id === 'equity|6|2|1') ? 'equity|6|2|1' : b2Top[0].cfg.id;
  L.push(`**每間受託人全期成績：${ROT_GRID.find(g => g.id === showId).label}**`, '', '| 受託人 | 輪動年回報 | 輪動最大跌幅 | 平均持有年回報 | 平均持有最大跌幅 | 核心累積基金年回報 | 核心累積基金最大跌幅 | 每年換基金次數 |', '|---|---|---|---|---|---|---|---|');
  B2.forEach(p => { const r = p.results.find(x => x.cfg.id === showId); if (!r) return;
    L.push(`| ${PROVIDER_LABEL[p.provider] || p.provider} | ${pct(r.all.cagr)} | ${pctU(r.all.mdd)} | ${pct(r.bAll.cagr)} | ${pctU(r.bAll.mdd)} | ${p.caf ? pct(p.caf.all.cagr) : '—'} | ${p.caf ? pctU(p.caf.all.mdd) : '—'} | ${num(r.chgPerYr)} |`); });
  L.push('');
} else L.push(SELFTEST ? '自我測試不包括此部分。' : '未能從 data/monthly.csv 取得足夠的基金歷史。', '');

L.push('## 重要提示', '');
L.push('- 回測只反映過去，不代表將來表現。');
L.push('- 「前段最好」的組合若在後段明顯變差，代表只是剛好配合過去，不應採用。');
L.push('- B2 的基金歷史只有幾年，而且用月底價即日成交，結果會比實際樂觀。');
L.push('- 沒有計算買賣差價；A 及 B1 部分沒有計算離場期間保守基金的回報。', '');

fs.writeFileSync(`${OUT_DIR}/report2.md`, L.join('\n'));
fs.writeFileSync(`${OUT_DIR}/results2.json`, JSON.stringify({
  generated: new Date().toISOString(), range: RANGE, delay: DELAY, symbols: allSyms, skipped,
  A: A.map(r => ({ id: r.rule.id, label: r.rule.label, all: aggA(r, 'all', allSyms), first: aggA(r, 'first', allSyms), second: aggA(r, 'second', allSyms), per: r.per })),
  B1, B2: B2.map(p => ({ provider: p.provider, cash: p.cashName, caf: p.caf, results: p.results })),
}, null, 1) + '\n');
console.log(`✔ 完成：${OUT_DIR}/report2.md、${OUT_DIR}/results2.json`);
