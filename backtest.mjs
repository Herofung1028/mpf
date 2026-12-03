// 強積金影子 ETF 訊號回測（由 GitHub Actions 手動啟動；不影響每日更新流程）
// 用法：
//   node backtest.mjs            → 下載 Yahoo 每日 OHLC，回測後寫入 backtest/report.md 及 backtest/results.json
//   node backtest.mjs selftest   → 不上網，用模擬數據檢查程式能否正常運行
// 環境變數：BT_RANGE（預設 10y）、BT_CORR（相似度門檻，預設 0.9）、BT_DELAY（訊號後幾個交易日才成交，預設 2）
import fs from 'node:fs';

const SELFTEST = process.argv[2] === 'selftest';
const RANGE = process.env.BT_RANGE || '10y';
const CORR_TH = +(process.env.BT_CORR || 0.9);
const DELAY = Math.max(0, parseInt(process.env.BT_DELAY || '2', 10));
const OUT_DIR = SELFTEST ? 'backtest_selftest' : 'backtest';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 與 update.mjs 的 BENCH_POOL 相同
const POOL = [
  ['2800.HK', '盈富基金'], ['2833.HK', '恒生指數ETF'], ['EWH', 'iShares MSCI香港'],
  ['2828.HK', '恒生中國企業ETF'], ['3033.HK', '南方東英恒生科技'], ['3067.HK', 'iShares恒生科技'],
  ['2801.HK', 'iShares核心MSCI中國'], ['FXI', 'iShares中國大型股'], ['MCHI', 'iShares MSCI中國'],
  ['3188.HK', '華夏滬深300'], ['2823.HK', 'iShares富時A50'],
  ['SPY', '標普500 ETF'], ['VTI', '美國全市場 ETF'], ['QQQ', '納斯達克100 ETF'],
  ['VT', '全世界股票 ETF'], ['ACWI', 'MSCI全球 ETF'], ['URTH', 'MSCI世界(已發展) ETF'],
  ['EFA', 'MSCI歐澳遠東 ETF'], ['EEM', 'MSCI新興市場 ETF'], ['VWO', '新興市場 ETF'],
  ['VGK', '富時歐洲 ETF'], ['EZU', 'MSCI歐元區 ETF'],
  ['AAXJ', 'MSCI亞洲(日本除外) ETF'], ['3010.HK', 'iShares核心MSCI亞洲除日本'], ['AIA', 'iShares亞洲50'],
  ['EPP', 'MSCI太平洋(日本除外) ETF'], ['VPL', '太平洋 ETF'],
  ['EWJ', 'MSCI日本 ETF'], ['DXJ', '日本(對沖匯率) ETF'], ['EWY', 'MSCI韓國 ETF'], ['EWT', 'MSCI台灣 ETF'],
  ['XLV', '醫療保健 ETF'], ['IXJ', '環球醫療保健 ETF'], ['XLK', '科技行業 ETF'],
  ['AGG', '美國綜合債券 ETF'], ['BND', '美國總體債券 ETF'], ['BNDX', '國際債券(對沖) ETF'],
  ['BWX', '國際國債 ETF'], ['IGOV', '國際國債(已發展) ETF'], ['LQD', '投資級公司債 ETF'],
  ['EMB', '新興市場美元債 ETF'], ['TLT', '20年以上美國國債 ETF'], ['2819.HK', 'ABF香港創富債券'],
  ['AOA', '進取配置 80/20 ETF'], ['AOR', '增長配置 60/40 ETF'], ['AOM', '溫和配置 40/60 ETF'], ['AOK', '保守配置 30/70 ETF'],
];
const NAME = new Map(POOL);

// ---------- 小工具 ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const pctU = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 2) => v == null || !isFinite(v) ? '—' : v.toFixed(d);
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
const keyOf = (provider, name) => `${provider}_${String(name).toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '')}`;

// ---------- 數據 ----------
async function fetchYahoo(symbol, range) {
  let lastErr = '';
  for (const host of ['query1', 'query2']) {
    try {
      const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&includePrePost=false`;
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      if (!r?.timestamp?.length) throw new Error(j?.chart?.error?.description || '沒有數據');
      const q = r.indicators?.quote?.[0] || {};
      // 用「經調整收市價」計回報（包括派息），開高低按相同比例調整，令指標與回報一致
      const adj = r.indicators?.adjclose?.[0]?.adjclose || [];
      const off = r.meta?.gmtoffset ?? 0;
      const rows = [];
      r.timestamp.forEach((ts, i) => {
        const c0 = q.close?.[i];
        if (!(c0 > 0)) return;
        const k = adj[i] > 0 ? adj[i] / c0 : 1;
        const o = q.open?.[i] > 0 ? q.open[i] : c0;
        const h = Math.max(o, c0, q.high?.[i] > 0 ? q.high[i] : 0);
        const l = Math.min(o, c0, q.low?.[i] > 0 ? q.low[i] : Infinity);
        rows.push({ date: new Date((ts + off) * 1000).toISOString().slice(0, 10), h: h * k, l: l * k, c: c0 * k });
      });
      return rows.sort((a, b) => a.date < b.date ? -1 : 1);
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
// 模擬數據（只供 selftest）：帶趨勢轉換的隨機走勢
function synthSeries(seed, n = 2600) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const rows = []; let c = 100, drift = 0.0004, t = Date.UTC(2016, 0, 4);
  for (let i = 0; i < n; i++) {
    if (i % 250 === 0) drift = (rnd() - 0.35) * 0.0015;
    const r = drift + gauss() * 0.011, o = c; c = c * (1 + r);
    const h = Math.max(o, c) * (1 + Math.abs(gauss()) * 0.004), l = Math.min(o, c) * (1 - Math.abs(gauss()) * 0.004);
    rows.push({ date: new Date(t).toISOString().slice(0, 10), h, l, c });
    t += 86400000; while ([0, 6].includes(new Date(t).getUTCDay())) t += 86400000;
  }
  return rows;
}

// ---------- 指標 ----------
function smaArr(v, n) { const out = new Array(v.length).fill(null); let s = 0; for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function rollMax(v, n) { const out = new Array(v.length).fill(null); for (let i = n - 1; i < v.length; i++) { let m = -Infinity; for (let k = i - n + 1; k <= i; k++) if (v[k] > m) m = v[k]; out[i] = m; } return out; }
function rollMin(v, n) { const out = new Array(v.length).fill(null); for (let i = n - 1; i < v.length; i++) { let m = Infinity; for (let k = i - n + 1; k <= i; k++) if (v[k] < m) m = v[k]; out[i] = m; } return out; }
// 通達信 SMA(X,M,1)：Y = (X + (M-1)*Y') / M
function tdxSma(v, m) { const out = new Array(v.length).fill(null); let y = null; for (let i = 0; i < v.length; i++) { if (v[i] == null) continue; y = y == null ? v[i] : (v[i] + (m - 1) * y) / m; out[i] = y; } return out; }

function prepare(rows) {
  const S = { dates: rows.map(r => r.date), t: rows.map(r => Date.parse(r.date + 'T00:00:00Z')), h: rows.map(r => r.h), l: rows.map(r => r.l), c: rows.map(r => r.c), n: rows.length, ma: {}, hh: {}, ll: {} };
  for (const n of [34, 50, 89, 200]) S.ma[n] = smaArr(S.c, n);
  return S;
}
// 用戶的 J2 指標：RSV(N) → K=SMA(RSV,M1,1) → D=SMA(K,M2,1) → J=3K-2D；連同回調支持位／反彈阻力位
function j2Events(S, N, M1, M2, lo, hi, tol) {
  if (!S.hh[N]) { S.hh[N] = rollMax(S.h, N); S.ll[N] = rollMin(S.l, N); }
  const HH = S.hh[N], LL = S.ll[N], n = S.n;
  const rsv = new Array(n).fill(null);
  for (let i = 0; i < n; i++) if (HH[i] != null) rsv[i] = HH[i] > LL[i] ? (S.c[i] - LL[i]) / (HH[i] - LL[i]) * 100 : 50;
  const K = tdxSma(rsv, M1), D = tdxSma(K, M2), J = K.map((k, i) => k == null ? null : 3 * k - 2 * D[i]);
  const ev = { J, buy: new Uint8Array(n), sell: new Uint8Array(n), touchS: new Uint8Array(n), touchR: new Uint8Array(n), breakS: new Uint8Array(n) };
  let lastBuy = -1, lastSell = -1, pS = false, pR = false, pB = false;
  for (let i = 1; i < n; i++) {
    if (J[i] == null || J[i - 1] == null) continue;
    const isBuy = J[i - 1] <= lo && J[i] > lo, isSell = J[i - 1] >= hi && J[i] < hi;
    // 與原公式一致：觸及判斷用「信號之後」的 K 線（買後距離 > 0）
    const inBuy = lastBuy >= 0 && lastBuy > lastSell, inSell = lastSell >= 0 && lastSell > lastBuy;
    const sup = inBuy ? LL[lastBuy] : null, resi = inSell ? HH[lastSell] : null;
    const tS = inBuy && S.l[i] <= sup * (1 + tol) && S.c[i] > sup * (1 - tol);
    const tR = inSell && S.h[i] >= resi * (1 - tol) && S.c[i] < resi * (1 + tol);
    const bS = inBuy && S.c[i] <= sup * (1 - tol);
    if (tS && !pS) ev.touchS[i] = 1;
    if (tR && !pR) ev.touchR[i] = 1;
    if (bS && !pB) ev.breakS[i] = 1;
    pS = tS; pR = tR; pB = bS;
    if (isBuy) { ev.buy[i] = 1; lastBuy = i; pS = pB = false; }
    if (isSell) { ev.sell[i] = 1; lastSell = i; pR = false; }
  }
  return ev;
}

// ---------- 策略 ----------
// mode: 'BH' 長揸｜'RAW' 只跟 J2 買賣｜'TREND' 200天線規則｜'TREND_J2' 200天線規則＋入市要 J2 確認
const WARM = 220;
function simulate(S, cfg, ev) {
  const n = S.n, des = new Uint8Array(n), c = S.c, m200 = S.ma[200], mF = S.ma[cfg.fast || 34];
  if (cfg.mode === 'BH') { des.fill(1); return des; }
  if (cfg.mode === 'RAW') { let p = 0; for (let i = 0; i < n; i++) { if (ev.buy[i]) p = 1; else if (ev.sell[i]) p = 0; des[i] = p; } return des; }
  let pos = c[WARM] > m200[WARM] ? 1 : 0, below = 0, peak = c[WARM], lastSig = -999;
  for (let i = WARM; i < n; i++) {
    if (ev && (ev.buy[i] || ev.touchS[i])) lastSig = i;
    if (pos) {
      peak = Math.max(peak, c[i]);
      below = c[i] < m200[i] ? below + 1 : 0;
      const exit = below >= cfg.confirm || c[i] < m200[i] * 0.97 || (cfg.stop > 0 && c[i] <= peak * (1 - cfg.stop));
      if (exit) { pos = 0; below = 0; }
    } else {
      const trendOk = c[i] > m200[i] && c[i] > mF[i] && mF[i] > mF[i - 5];
      const sigOk = cfg.mode !== 'TREND_J2' || i - lastSig <= 10;
      if (trendOk && sigOk) { pos = 1; peak = c[i]; below = 0; }
    }
    des[i] = pos;
  }
  return des;
}
// 第 i 日收市後出訊號 → 第 i+DELAY 日收市價成交；離場期間回報當作 0（保守基金回報另計）
function measure(S, des, a, b) {
  let eq = 1, peak = 1, mdd = 0, sw = 0, inDays = 0;
  for (let t = a + 1; t < b; t++) {
    const k = t - 1 - DELAY, held = k >= 0 ? des[k] : 0, prev = k - 1 >= 0 ? des[k - 1] : held;
    if (held !== prev) sw++;
    if (held) { eq *= S.c[t] / S.c[t - 1]; inDays++; }
    if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak;
  }
  const days = b - a - 1, yrs = days / 252;
  const cagr = yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0;
  return { cagr, mdd, total: eq - 1, swPerYr: yrs > 0 ? sw / yrs : 0, inMkt: days > 0 ? inDays / days : 0 };
}

// ---------- 參數組合 ----------
const J2_DEFAULT = { N: 34, M1: 5, M2: 1, lo: 20, hi: 80 };
const GRID = [];
GRID.push({ id: 'BH', mode: 'BH', label: '長揸不動' });
for (const N of [21, 34, 55]) for (const [lo, hi] of [[20, 80], [25, 75]])
  GRID.push({ id: `RAW|N${N}|${lo}/${hi}`, mode: 'RAW', N, lo, hi, tol: 0.005, label: `只跟 J2 買賣（N=${N}，${lo}/${hi}）` });
for (const fast of [34, 50]) for (const confirm of [3, 5, 10]) for (const stop of [0, 0.08, 0.10]) {
  GRID.push({ id: `TREND|f${fast}|c${confirm}|s${stop}`, mode: 'TREND', fast, confirm, stop, label: `200天線＋${fast}天線，跌穿確認 ${confirm} 日，${stop ? '高位回落 ' + stop * 100 + '% 止蝕' : '無止蝕'}` });
  for (const N of [21, 34, 55]) for (const [lo, hi] of [[20, 80], [25, 75]]) for (const tol of [0.005, 0.015])
    GRID.push({ id: `TREND_J2|f${fast}|c${confirm}|s${stop}|N${N}|${lo}/${hi}|t${tol}`, mode: 'TREND_J2', fast, confirm, stop, N, lo, hi, tol,
      label: `200天線＋${fast}天線，確認 ${confirm} 日，${stop ? '止蝕 ' + stop * 100 + '%' : '無止蝕'}；入市要 J2（N=${N}，${lo}/${hi}，容差 ${tol * 100}%）` });
}
const DEFAULT_IDS = ['BH', 'RAW|N34|20/80', 'TREND|f34|c5|s0.08', 'TREND|f50|c5|s0.08', 'TREND|f34|c5|s0', 'TREND_J2|f34|c5|s0.08|N34|20/80|t0.015'];

// ---------- 主程式 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. 找出相似度達標的基金及其影子 ETF（來自每日更新產生的 data/signals.json）
let matchedFunds = [];
try {
  const sig = JSON.parse(fs.readFileSync('data/signals.json', 'utf8'));
  matchedFunds = (sig.funds || []).filter(f => f.etf && f.etf.corr >= CORR_TH).map(f => ({ key: f.key, provider: f.provider, name: f.name, symbol: f.etf.symbol, corr: f.etf.corr }));
} catch (e) {}
let symbols = [...new Set(matchedFunds.map(f => f.symbol))];
let scopeNote = `相似度 ≥ ${(CORR_TH * 100).toFixed(0)}% 的基金所對應的 ${symbols.length} 隻 ETF（共 ${matchedFunds.length} 隻基金）`;
if (SELFTEST) { symbols = ['SYN1', 'SYN2', 'SYN3', 'SYN4', 'SYN5']; scopeNote = '模擬數據（自我測試）'; }
else if (symbols.length < 3) { symbols = POOL.map(p => p[0]); scopeNote = `未能從 data/signals.json 找到足夠的高相似度配對，改為測試全部 ${symbols.length} 隻 ETF`; }

// 2. 下載每日數據
console.log(`▶ 1. 下載 ${symbols.length} 隻 ETF 的每日數據（${RANGE}）`);
const SER = new Map(), failed = [];
for (const [i, sym] of symbols.entries()) {
  try {
    const rows = SELFTEST ? synthSeries(1000 + i * 77) : await fetchYahoo(sym, RANGE);
    if (rows.length < WARM + 500) throw new Error(`數據太短（${rows.length} 日）`);
    SER.set(sym, prepare(rows));
    console.log(`  ✔ ${sym}：${rows.length} 個交易日（${rows[0].date} 至 ${rows[rows.length - 1].date}）`);
  } catch (e) { failed.push(sym); console.log(`  ⚠ ${sym} 略過：${e.message}`); }
  if (!SELFTEST) await sleep(400);
}
if (!SER.size) { console.log('✘ 沒有任何可用數據'); process.exit(1); }

// 3. 逐個參數組合回測；前 60% 時段用來揀參數，後 40% 用來驗證
console.log(`▶ 2. 回測 ${GRID.length} 個參數組合`);
const evCache = new Map();
const getEv = (sym, S, c) => {
  if (!c.N) return null;
  const k = `${sym}|${c.N}|${c.lo}|${c.hi}|${c.tol}`;
  if (!evCache.has(k)) evCache.set(k, j2Events(S, c.N, J2_DEFAULT.M1, J2_DEFAULT.M2, c.lo, c.hi, c.tol));
  return evCache.get(k);
};
const results = [];
const desCache = new Map(); // 預設組合的持倉序列，供基金對照
for (const cfg of GRID) {
  const per = {};
  for (const [sym, S] of SER) {
    const des = simulate(S, cfg, getEv(sym, S, cfg));
    const split = WARM + Math.floor((S.n - WARM) * 0.6);
    per[sym] = { train: measure(S, des, WARM, split), test: measure(S, des, split, S.n), all: measure(S, des, WARM, S.n) };
    if (DEFAULT_IDS.includes(cfg.id)) desCache.set(cfg.id + '|' + sym, des);
  }
  results.push({ cfg, per });
}
const bh = results.find(r => r.cfg.id === 'BH');
function agg(r, seg) {
  const syms = Object.keys(r.per), x = syms.map(s => r.per[s][seg]), b = syms.map(s => bh.per[s][seg]);
  return {
    cagr: median(x.map(v => v.cagr)), mdd: median(x.map(v => v.mdd)),
    excess: median(x.map((v, i) => v.cagr - b[i].cagr)),
    calmar: median(x.map(v => v.mdd > 0.005 ? v.cagr / v.mdd : 0)),
    sw: mean(x.map(v => v.swPerYr)), inMkt: mean(x.map(v => v.inMkt)),
    beatRet: x.filter((v, i) => v.cagr >= b[i].cagr).length / syms.length,
    beatDd: x.filter((v, i) => v.mdd < b[i].mdd).length / syms.length,
  };
}
results.forEach(r => { r.train = agg(r, 'train'); r.test = agg(r, 'test'); r.all = agg(r, 'all'); });
// 揀參數：以「前段」的回報／最大跌幅比率排名；每年轉換多於 6 次的不考慮（強積金不宜頻繁轉換）
const ranked = results.filter(r => r.cfg.mode !== 'BH' && r.train.sw <= 6).sort((a, b) => b.train.calmar - a.train.calmar);
const top = ranked.slice(0, 10);
const best = top[0];

// 4. 訊號事後表現（事件研究）：訊號出現後 DELAY 日成交，之後 1／3／6 個月的升跌
console.log('▶ 3. 計算各類訊號出現後的表現');
const HZ = [[21, '1個月'], [63, '3個月'], [126, '6個月']];
function eventStudy(tol) {
  const B = {}; // 類別 → horizon → 回報[]
  const push = (k, h, v) => ((B[k] = B[k] || {})[h] = B[k][h] || []).push(v);
  for (const [sym, S] of SER) {
    const ev = j2Events(S, J2_DEFAULT.N, J2_DEFAULT.M1, J2_DEFAULT.M2, J2_DEFAULT.lo, J2_DEFAULT.hi, tol);
    for (let i = WARM; i < S.n; i++) {
      const e = i + DELAY, above = S.c[i] > S.ma[200][i];
      for (const [h] of HZ) {
        if (e + h >= S.n) continue;
        const r = S.c[e + h] / S.c[e] - 1;
        push('ALL', h, r); push(above ? 'ALL_UP' : 'ALL_DN', h, r);
        for (const [k, arr] of [['BUY', ev.buy], ['TOUCH_S', ev.touchS], ['SELL', ev.sell], ['TOUCH_R', ev.touchR], ['BREAK_S', ev.breakS]])
          if (arr[i]) { push(k, h, r); push(k + (above ? '_UP' : '_DN'), h, r); }
      }
    }
  }
  const out = {};
  for (const k in B) { out[k] = {}; for (const [h] of HZ) { const a = B[k][h] || []; out[k][h] = { n: a.length, mean: mean(a), median: median(a), win: a.length ? a.filter(v => v > 0).length / a.length : null }; } }
  return out;
}
const ES = { 0.005: eventStudy(0.005), 0.015: eventStudy(0.015) };

// 5. 以強積金基金自己的價格對照（月價為主，屬粗略估算）
console.log('▶ 4. 以強積金基金價格對照');
const fundCheck = [];
if (!SELFTEST && matchedFunds.length) {
  const fmap = new Map();
  const add = (p, f, d, v, daily) => { if (!d || !(v > 0)) return; const k = keyOf(p || 'hangseng', f); if (!fmap.has(k)) fmap.set(k, new Map()); const m = fmap.get(k); if (daily || !m.has(d)) m.set(d, v); };
  readCsv('data/monthly.csv').forEach(r => add(r.provider, r.fund, r.date, +r.price, false));
  readCsv('data/daily.csv').forEach(r => add(r.provider, r.fund, r.date, +r.bid, true));
  const useIds = [...new Set([best?.cfg.id, 'TREND|f34|c5|s0.08'].filter(Boolean))];
  for (const f of matchedFunds) {
    const S = SER.get(f.symbol), m = fmap.get(f.key);
    if (!S || !m) continue;
    const pts = [...m.entries()].map(([d, v]) => ({ t: Date.parse(d + 'T00:00:00Z'), v })).sort((a, b) => a.t - b.t).filter(p => p.t >= S.t[WARM + DELAY]);
    if (pts.length < 24) continue;
    const row = { provider: f.provider, name: f.name, symbol: f.symbol, corr: f.corr, points: pts.length, from: new Date(pts[0].t).toISOString().slice(0, 10) };
    const run = des => {
      let eq = 1, peak = 1, mdd = 0, j = 0;
      for (let k = 0; k < pts.length - 1; k++) {
        while (j + 1 < S.n && S.t[j + 1] <= pts[k].t) j++;
        const held = des ? (j - DELAY >= 0 ? des[j - DELAY] : 0) : 1;
        if (held) eq *= pts[k + 1].v / pts[k].v;
        if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak;
      }
      return { total: eq - 1, mdd };
    };
    row.bh = run(null);
    row.strat = {};
    for (const id of useIds) {
      let des = desCache.get(id + '|' + f.symbol);
      if (!des) { const cfg = GRID.find(g => g.id === id); des = simulate(S, cfg, getEv(f.symbol, S, cfg)); }
      row.strat[id] = run(des);
    }
    fundCheck.push(row);
  }
}

// ---------- 報告 ----------
const L = [];
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const any = [...SER.values()][0];
L.push(`# 影子 ETF 訊號回測報告（${today}）`, '');
L.push(`- 測試範圍：${scopeNote}`);
L.push(`- 成功回測：${SER.size} 隻${failed.length ? `；略過：${failed.join('、')}` : ''}`);
L.push(`- 數據：Yahoo 每日經調整價（${RANGE}，例：${any.dates[0]} 至 ${any.dates[any.n - 1]}）`);
L.push(`- 成交假設：訊號出現後第 ${DELAY} 個交易日的收市價成交；離場期間回報當作 0%`);
L.push(`- 「前段」＝每隻 ETF 較早的 60% 時間（用來揀參數）；「後段」＝最近 40%（用來驗證，揀參數時沒有看過）`);
L.push(`- 表內數字為各 ETF 的中位數；「贏長揸」＝有幾多成 ETF 的年回報不低於長揸；「跌幅較小」＝有幾多成 ETF 的最大跌幅小於長揸`, '');

const row = (r, seg) => { const a = r[seg]; return `| ${pct(a.cagr)} | ${pctU(a.mdd)} | ${pct(a.excess)} | ${num(a.sw, 1)} | ${pctU(a.inMkt, 0)} | ${pctU(a.beatRet, 0)} | ${pctU(a.beatDd, 0)} |`; };
const HEAD = '| 年回報 | 最大跌幅 | 對比長揸 | 每年轉換 | 在市時間 | 贏長揸 | 跌幅較小 |';
const SEP = '|---|---|---|---|---|---|---|';

L.push('## 1. 預設組合的成績', '');
for (const id of DEFAULT_IDS) {
  const r = results.find(x => x.cfg.id === id); if (!r) continue;
  L.push(`**${r.cfg.label}**`, '', '| 時段 ' + HEAD, '|---' + SEP, `| 前段 ${row(r, 'train')}`, `| 後段 ${row(r, 'test')}`, `| 全期 ${row(r, 'all')}`, '');
}

L.push('## 2. 前段成績最好的 10 個組合，及其後段表現', '');
L.push('排名準則：前段的「年回報 ÷ 最大跌幅」；每年轉換多於 6 次的組合已剔除。後段成績明顯變差，代表該組合只是剛好配合過去。', '');
top.forEach((r, i) => {
  L.push(`**${i + 1}. ${r.cfg.label}**`, '', '| 時段 ' + HEAD, '|---' + SEP, `| 前段 ${row(r, 'train')}`, `| 後段 ${row(r, 'test')}`, '');
});

L.push('## 3. 單一參數的影響（後段，其他參數取平均）', '');
const effect = (title, field, modes) => {
  const rs = results.filter(r => modes.includes(r.cfg.mode));
  const vals = [...new Set(rs.map(r => r.cfg[field]))];
  L.push(`**${title}**`, '', '| 數值 | 年回報 | 最大跌幅 | 對比長揸 | 每年轉換 |', '|---|---|---|---|---|');
  vals.forEach(v => { const g = rs.filter(r => r.cfg[field] === v).map(r => r.test);
    L.push(`| ${field === 'stop' ? (v ? v * 100 + '%' : '無') : field === 'tol' ? v * 100 + '%' : v} | ${pct(mean(g.map(x => x.cagr)))} | ${pctU(mean(g.map(x => x.mdd)))} | ${pct(mean(g.map(x => x.excess)))} | ${num(mean(g.map(x => x.sw)), 1)} |`); });
  L.push('');
};
effect('中線均線（34 對 50）', 'fast', ['TREND']);
effect('跌穿 200 天線的確認日數', 'confirm', ['TREND']);
effect('高位回落止蝕', 'stop', ['TREND']);
effect('J2 週期 N（入市要 J2 確認的組合）', 'N', ['TREND_J2']);
effect('J2 買賣線（下限）', 'lo', ['TREND_J2']);
effect('支持位容差', 'tol', ['TREND_J2']);
{
  const a = results.filter(r => r.cfg.mode === 'TREND').map(r => r.test), b = results.filter(r => r.cfg.mode === 'TREND_J2').map(r => r.test);
  L.push('**入市是否需要 J2 確認**', '', '| 做法 | 年回報 | 最大跌幅 | 對比長揸 | 每年轉換 | 在市時間 |', '|---|---|---|---|---|---|');
  L.push(`| 不需要（只看均線） | ${pct(mean(a.map(x => x.cagr)))} | ${pctU(mean(a.map(x => x.mdd)))} | ${pct(mean(a.map(x => x.excess)))} | ${num(mean(a.map(x => x.sw)), 1)} | ${pctU(mean(a.map(x => x.inMkt)), 0)} |`);
  L.push(`| 需要 J2 買或觸及支持 | ${pct(mean(b.map(x => x.cagr)))} | ${pctU(mean(b.map(x => x.mdd)))} | ${pct(mean(b.map(x => x.excess)))} | ${num(mean(b.map(x => x.sw)), 1)} | ${pctU(mean(b.map(x => x.inMkt)), 0)} |`, '');
}

L.push('## 4. 你的 J2 指標（N=34, M1=5, M2=1, 20/80）：訊號出現後的升跌', '');
L.push('「所有日子」是對照組：隨便任何一日買入的平均結果。訊號的成功率要高過對照組才算有用。', '');
const EV_LABEL = [['ALL', '所有日子（對照）'], ['ALL_UP', '所有日子・200天線之上'], ['ALL_DN', '所有日子・200天線之下'],
  ['BUY', 'J2 買'], ['BUY_UP', 'J2 買・200天線之上'], ['BUY_DN', 'J2 買・200天線之下'],
  ['TOUCH_S', '首次觸及支持（買入）'], ['TOUCH_S_UP', '觸及支持・200天線之上'], ['TOUCH_S_DN', '觸及支持・200天線之下'],
  ['BREAK_S', '收市跌穿支持'], ['SELL', 'J2 賣'], ['SELL_UP', 'J2 賣・200天線之上'], ['SELL_DN', 'J2 賣・200天線之下'],
  ['TOUCH_R', '首次觸及阻力（沽出）']];
for (const tol of [0.005, 0.015]) {
  L.push(`**容差 ${tol * 100}%**`, '', '| 訊號 | 次數 | 1個月後上升比率 | 1個月平均 | 3個月後上升比率 | 3個月平均 | 6個月後上升比率 | 6個月平均 |', '|---|---|---|---|---|---|---|---|');
  for (const [k, lab] of EV_LABEL) {
    const e = ES[tol][k]; if (!e) continue;
    L.push(`| ${lab} | ${e[21].n} | ${pctU(e[21].win, 0)} | ${pct(e[21].mean)} | ${pctU(e[63].win, 0)} | ${pct(e[63].mean)} | ${pctU(e[126].win, 0)} | ${pct(e[126].mean)} |`);
  }
  L.push('');
}
L.push('註：對「買」類訊號，上升比率愈高愈好；對「賣」類訊號，上升比率愈低才代表訊號有用。', '');

L.push('## 5. 每隻 ETF 的全期成績', '');
const showIds = [...new Set(['TREND|f34|c5|s0.08', best?.cfg.id].filter(Boolean))];
for (const id of showIds) {
  const r = results.find(x => x.cfg.id === id);
  L.push(`**${r.cfg.label}**`, '', '| ETF | 策略年回報 | 長揸年回報 | 策略最大跌幅 | 長揸最大跌幅 | 每年轉換 |', '|---|---|---|---|---|---|');
  for (const sym of Object.keys(r.per)) { const a = r.per[sym].all, b = bh.per[sym].all;
    L.push(`| ${sym} ${NAME.get(sym) || ''} | ${pct(a.cagr)} | ${pct(b.cagr)} | ${pctU(a.mdd)} | ${pctU(b.mdd)} | ${num(a.swPerYr, 1)} |`); }
  L.push('');
}

if (fundCheck.length) {
  L.push('## 6. 用強積金基金自己的價格對照（粗略）', '');
  L.push('按 ETF 訊號決定持有或離場，但回報用基金自己的價格計。基金早年只有每月一個價，所以成交時間可能有最多一個月的誤差，只適合用來確認方向是否一致。', '');
  const ids = Object.keys(fundCheck[0].strat);
  for (const id of ids) {
    const cfg = GRID.find(g => g.id === id);
    L.push(`**${cfg.label}**`, '', '| 受託人 | 基金 | ETF | 相似度 | 策略總回報 | 長揸總回報 | 策略最大跌幅 | 長揸最大跌幅 | 由 |', '|---|---|---|---|---|---|---|---|---|');
    fundCheck.forEach(f => L.push(`| ${f.provider} | ${f.name} | ${f.symbol} | ${(f.corr * 100).toFixed(1)}% | ${pct(f.strat[id].total)} | ${pct(f.bh.total)} | ${pctU(f.strat[id].mdd)} | ${pctU(f.bh.mdd)} | ${f.from} |`));
    const better = fundCheck.filter(f => f.strat[id].mdd < f.bh.mdd).length, win = fundCheck.filter(f => f.strat[id].total >= f.bh.total).length;
    L.push('', `小結：${fundCheck.length} 隻基金中，${win} 隻策略回報不低於長揸，${better} 隻最大跌幅較小。`, '');
  }
}

L.push('## 重要提示', '');
L.push('- 回測只反映過去，不代表將來表現；其用途是剔走明顯不合理的設定。');
L.push('- 過去十年環球股市整體向上，任何會離場的策略在回報上都較難勝過長揸，重點應看最大跌幅有否明顯減少，以及轉換次數是否可接受。');
L.push('- 沒有計算離場期間保守／保證基金的回報，亦沒有計算買賣差價。');
L.push('- 每隻 ETF 的訊號次數不多，組合之間的細微差別沒有統計意義。', '');

fs.writeFileSync(`${OUT_DIR}/report.md`, L.join('\n'));
fs.writeFileSync(`${OUT_DIR}/results.json`, JSON.stringify({
  generated: new Date().toISOString(), range: RANGE, delay: DELAY, corrThreshold: CORR_TH, symbols: [...SER.keys()], failed,
  best: best ? { id: best.cfg.id, cfg: best.cfg, train: best.train, test: best.test } : null,
  configs: results.map(r => ({ id: r.cfg.id, cfg: r.cfg, train: r.train, test: r.test, all: r.all })),
  eventStudy: ES, fundCheck,
}, null, 1) + '\n');
console.log(`✔ 完成：${OUT_DIR}/report.md、${OUT_DIR}/results.json`);
if (best) console.log(`  前段最佳：${best.cfg.label}｜後段 年回報 ${pct(best.test.cagr)}、最大跌幅 ${pctU(best.test.mdd)}、每年轉換 ${num(best.test.sw, 1)} 次`);
