// 強積金雷達：每月強弱輪動名單 ＋ 資訊提示 ＋ Telegram 自助登記及個人化提醒
// 用法（由 GitHub Actions 執行，須在 update.mjs 之後）：
//   node radar.mjs build   → 計算各公司每月強弱名單、輪動成績、ETF 資訊提示，寫入 data/rotation.json、data/etf_alerts.json
//   node radar.mjs poll    → 讀取用戶傳給 Telegram bot 的訊息（登記、更新持倉、停止等）並回覆
//   node radar.mjs send    → 按每位用戶的持倉發出每月名單及資訊提示
// 需要的 Secrets：TG_BOT_TOKEN（bot）、TG_CHAT_ID（管理員，即你自己）、SUBS_KEY（加密用戶資料的密碼，自訂一串長字）
// 可選：TG_INVITE（邀請碼；不設即任何人找到 bot 都可登記）
import fs from 'node:fs';
import crypto from 'node:crypto';

const CMD = process.argv[2] || 'build';
const DATA = process.env.RADAR_DATA || 'data';
const TOKEN = process.env.TG_BOT_TOKEN || '';
const ADMIN = String(process.env.TG_CHAT_ID || '').trim();
const SUBS_KEY = process.env.SUBS_KEY || '';
const INVITE = String(process.env.TG_INVITE || '').trim();
const MOCK = process.env.TG_MOCK || ''; // 只供本機測試：以檔案模擬 Telegram
const SITE_URL = process.env.SITE_URL || '';

// 規則（經回測後定下，改動前請重新回測）：每月底按 6 個月升幅排名，持有最強 2 隻股票基金；升幅為負的名額轉往保守基金
// buf＝緩衝：已持有的基金跌出頭 buf 名才換（第五輪回測：頭 3 名才換的回報相若或略高，換基金次數由每年約 3.5 次減至約 2.6 次）
// 只供測試（lookback.mjs）：可用環境變數 RADAR_LOOK／RADAR_TOP／RADAR_BUF 暫時改變規則；正式運行不會設定，維持 6／2／3
const W = String(process.env.RADAR_W || '').split(',').filter(Boolean).map(Number).filter(x => x >= 0);
const DELAY = +process.env.RADAR_DELAY_DAYS || 0;
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const RULE = { look: +process.env.RADAR_LOOK || 6, top: +process.env.RADAR_TOP || 2, buf: +process.env.RADAR_BUF || 3, abs: true };
const DISCLAIMER = '以上為按固定規則計算的訊號及過往數據，只供參考，並非投資建議。過往表現不代表將來。';

const PROVIDERS = { hangseng: '恒生智選', manulife: '宏利環球精選', hsbc: '滙豐智選', sunlife: '永明彩虹', aia: '友邦精選', haitong: '海通退休金', bocp: '中銀保誠簡易', bct: 'BCT積金之選', fidelity: '富達退休集成', principal: 'BCT 800系列（前信安800）', bea: '東亞集成信託' };
const provLabel = id => PROVIDERS[id] || id;

// ---------- 小工具 ----------
const p = f => `${DATA}/${f}`;
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(p(f), 'utf8')); } catch (e) { return d; } };
const writeJson = (f, o) => fs.writeFileSync(p(f), JSON.stringify(o, null, 1) + '\n');
function readCsv(file) {
  if (!fs.existsSync(p(file))) return [];
  const lines = fs.readFileSync(p(file), 'utf8').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = lines.shift().split(',');
  return lines.map(l => {
    const c = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    return Object.fromEntries(head.map((h, i) => [h, c[i]]));
  });
}
const keyOf = (provider, name) => `${provider}_${String(name).toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '')}`;
// 同一基金的不同收費類別（Class A／B／D／I／N／T）視為同一隻
const stripClass = name => String(name).replace(/\s*[-–—]\s*class\s*[a-z0-9]{1,2}\s*$/i, '').trim();
const baseKeyOf = (provider, name) => keyOf(provider, stripClass(name));
// 基金類別：與網頁 index.html 完全相同的規則（FUND_INFO → 英文關鍵字 → 積金局官方中文名），確保網頁與 bot 的「股票基金」一致
// （舊版 bot 用另一套規則，友邦美洲基金、全球基金、富達及東亞的香港追蹤指數基金等股票基金被漏出排名）
const FUND_INFO = [
  [/age\s*65/i, '65歲後基金', '混合資產'],
  [/core\s*accumulation/i, '核心累積基金', '混合資產'],
  [/retirement\s*income/i, '環球退休入息基金', '混合資產'],
  [/healthcare|health\s*care/i, '康健護理基金', '股票'],
  [/north\s*america/i, '北美股票基金', '股票'],
  [/united\s*states|u\.s\.|\bus\s+equity/i, '美國股票基金', '股票'],
  [/korea/i, '韓國股票基金', '股票'],
  [/taiwan/i, '台灣股票基金', '股票'],
  [/technology|\btech\b/i, '科技股票基金', '股票'],
  [/asian\s*bond|asia\s*bond/i, '亞洲債券基金', '債券'],
  [/world\s*equity/i, '環球股票基金', '股票'],
  [/europe/i, '歐洲股票基金', '股票'],
  [/asia\s*pacific|asian\s*equity/i, '亞太/亞洲股票基金', '股票'],
  [/japan/i, '日本股票基金', '股票'],
  [/china\s*enterprises|h-?share/i, '恒生中國企業指數基金', '股票'],
  [/hang\s*seng\s*index/i, '恒生指數基金', '股票'],
  [/hong\s*kong\s*(and|&)\s*chin(ese|a)/i, '香港及中國股票基金', '股票'],
  [/hong\s*kong\s*equity/i, '香港股票基金', '股票'],
  [/chinese\s*equity|china\s*equity/i, '中國股票基金', '股票'],
  [/global\s*equity|international\s*equity/i, '環球/國際股票基金', '股票'],
  [/global\s*bond|international\s*bond/i, '環球債券基金', '債券'],
  [/rmb\s*bond/i, '人民幣債券基金', '債券'],
  [/conservative/i, '強積金保守基金', '保守'],
  [/guaranteed/i, '保證基金', '保證'],
  [/growth/i, '增長基金', '混合資產'],
  [/balanced/i, '平衡基金', '混合資產'],
  [/stable/i, '穩定基金', '混合資產'],
  // 以下為補充規則（中文名留空 → 顯示積金局官方中文名稱）
  [/money\s*market|savings\s*fund|rmb\s*(and|&)\s*hkd/i, '', '保守'],
  [/mixed\s*asset|saveeasy|retireeasy|smart\s*retirement|\b20[2-6]\d\s*retirement|\b20[2-6]\d\s*fund/i, '', '混合資產'],
  [/aggressive|long\s*term\s*accumulation|manager'?s\s*choice|asset\s*allocation|global\s*diversification|portfolio/i, '', '混合資產'],
  [/\b(american|eurasia|world|green)\s*fund|\bsar\s*fund|tracker|china\s*value/i, '', '股票'],
];
function catFromZh(zh) {
  if (/貨幣市場|儲蓄基金|保守/.test(zh)) return '保守';
  if (/保證|保本/.test(zh)) return '保證';
  if (/債券/.test(zh)) return '債券';
  if (/混合|均衡|平衡|增長|平穩|穩定|組合|退休|儲蓄易|資產配置|分散/.test(zh)) return '混合資產';
  if (/股票|指數|追蹤/.test(zh)) return '股票';
  return null;
}
const catOf = (name, zh = '') => {
  const f = FUND_INFO.find(([re]) => re.test(name));
  if (f) return f[2];
  if (/equity|index|tech|korea|taiwan/i.test(name) && !/bond|balanced|stable|growth/i.test(name)) return '股票';
  if (/bond|income/i.test(name)) return '債券';
  return (zh && catFromZh(zh)) || '其他';
};
const isEquity = (name, zh = '') => catOf(name, zh) === '股票';
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const hkNow = () => new Date(Date.now() + 8 * 3600e3);
const hkDate = () => hkNow().toISOString().slice(0, 10);
const pctS = (v, d = 1) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const ymAdd = (ym, n) => { const d = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const ymLabel = ym => `${ym.slice(0, 4)} 年 ${+ym.slice(5, 7)} 月`;

// =====================================================================
// 1. 每月強弱名單及輪動成績
// =====================================================================
// 數據核對的門檻
const QC = { tol: 0.005, jump: 0.20, frozen: 8, monthEndDays: 6 };
const lastDayOf = ym => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
const DAYS = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
// 月底價：必須是該月最後 6 日之內的價格（每日數據中途斷了的月份，不會拿月中價當月底價）
function monthOf(pts) {
  const month = new Map();
  [...pts.keys()].sort().forEach(d => { const ym = d.slice(0, 7); if (DAYS(d, lastDayOf(ym)) <= QC.monthEndDays) month.set(ym, pts.get(d)); });
  return month;
}
// ---- 基金改名接駁 ----
// 積金局改名後，舊名稱停止、新名稱開始：如不接駁，新名稱要等 6 個月才再有排名，用戶以舊名登記的持倉亦會失效。
// (a) 交接：舊名最後一個價之後新名才開始，價格銜接（7 日內相差 ≤0.5%；或 45 日內相差 ≤10% 而且英文名相似）
// (b) 重疊：舊名仍有每日價（每日來源名稱未變），新名的積金局官方價與舊名同日價格相同（≤0.3%），而舊名已不在積金局名單
const enToks = n => new Set(stripClass(n).toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z0-9]+/).filter(t => t && !/^(fund|funds|mpf|the|and|of|scheme|portfolio)$/.test(t)));
const enSim = (a, b) => { const A = enToks(a), B = enToks(b), i = [...A].filter(x => B.has(x)).length; return i / (new Set([...A, ...B]).size || 1); };
const clsOf = n => (String(n).match(/\bclass\s*([a-z0-9]{1,2})\s*$/i) || [])[1]?.toUpperCase() || '';
function linkRenames(funds) {
  const links = [];
  for (const prov of new Set(funds.map(f => f.provider))) {
    const pf = funds.filter(f => f.provider === prov);
    const pFirst = pf.reduce((m, f) => !m || f.firstD < m ? f.firstD : m, '');
    for (const n of pf.filter(f => DAYS(pFirst, f.firstD) > 180).sort((a, b) => a.firstD < b.firstD ? -1 : 1)) {
      if (n.mergedInto) continue;
      let best = null;
      for (const o of pf) {
        if (o === n || o.mergedInto || o.firstD >= n.firstD || catOf(o.name, o.zh) !== catOf(n.name, n.zh)) continue;
        const co = clsOf(o.name), cn = clsOf(n.name); if (co && cn && co !== cn) continue;
        let score = null;
        if (o.lastD < n.firstD) {
          const gap = DAYS(o.lastD, n.firstD), r = Math.abs(Math.log(n.firstV / o.lastV)), sm = enSim(o.name, n.name);
          if (gap <= 7 && r <= 0.005) score = 10 - r * 100;
          else if (gap <= 45 && r <= 0.10 && sm >= 0.5) score = 5 + sm - r * 10;
        } else {
          const ov = [...n.official.keys()].filter(d => o.pts.has(d));
          if (ov.length && ov.every(d => !o.official.has(d) && Math.abs(n.official.get(d) / o.pts.get(d) - 1) <= 0.003)) score = 8 + ov.length;
        }
        if (score != null && (!best || score > best.score)) best = { o, score };
      }
      if (!best) continue;
      const o = best.o;
      o.pts.forEach((v, d) => { if (!n.pts.has(d)) n.pts.set(d, v); });
      o.official.forEach((v, d) => { if (!n.official.has(d)) n.official.set(d, v); });
      const ds = [...n.pts.keys()].sort();
      Object.assign(n, { month: monthOf(n.pts), firstD: ds[0], firstV: n.pts.get(ds[0]), lastD: ds[ds.length - 1], lastV: n.pts.get(ds[ds.length - 1]),
        offYm: new Set([...n.official.keys()].map(d => d.slice(0, 7))), hasDaily: n.hasDaily || o.hasDaily,
        lastDaily: [n.lastDaily, o.lastDaily].filter(Boolean).sort().pop() || null,
        aliases: [...(n.aliases || []), o.key, ...(o.aliases || [])], renamedFrom: o.zh || o.name,
        q: n.q.issue ? n.q : o.q.issue ? o.q : (n.q.checked ? n.q : o.q) });
      o.mergedInto = n.key;
      links.push(`${provLabel(prov)}：${o.zh || o.name} → ${n.zh || n.name}`);
    }
  }
  return links;
}
function loadFunds() {
  const zhMap = new Map();
  Object.entries(readJson('fund_names.json', {}) || {}).forEach(([prov, m]) => Object.entries(m || {}).forEach(([en, zh]) => zhMap.set(keyOf(prov, en), zh)));
  const map = new Map();
  const add = (prov, name, d, v, daily) => {
    if (!d || !(v > 0)) return;
    prov = prov || 'hangseng';
    const k = keyOf(prov, name);
    if (!map.has(k)) map.set(k, { key: k, provider: prov, name, pts: new Map(), official: new Map(), dailyPts: new Map() });
    const f = map.get(k);
    if (daily) { f.name = name; f.dailyPts.set(d, v); } else f.official.set(d, v); // official＝積金局每月官方價
    if (daily || !f.pts.has(d)) f.pts.set(d, v);
  };
  readCsv('monthly.csv').forEach(r => add(r.provider, r.fund, r.date, +r.price, false));
  readCsv('daily.csv').forEach(r => add(r.provider, r.fund, r.date, +r.bid, true));
  const funds = [...map.values()].map(f => {
    const dates = [...f.pts.keys()].sort();
    // 月底價：必須是該月最後 6 日之內的價格。每日數據中途斷了的月份，不會拿月中價當月底價
    const month = monthOf(f.pts);
    // ---- 數據核對 ----
    const q = { checked: 0, maxDiff: 0, issue: null, detail: '' };
    // (1) 每日價 對 積金局官方月底價（同一日）：最近 6 個有得比較的月份
    const cmp = [...f.official.keys()].sort().filter(d => f.dailyPts.has(d)).slice(-6);
    cmp.forEach(d => { const diff = Math.abs(f.dailyPts.get(d) / f.official.get(d) - 1); q.checked++; if (diff > q.maxDiff) q.maxDiff = diff; });
    const lastCmp = cmp[cmp.length - 1];
    if (lastCmp) { const diff = Math.abs(f.dailyPts.get(lastCmp) / f.official.get(lastCmp) - 1); q.lastCmp = lastCmp; if (diff > QC.tol) { q.issue = 'mismatch'; q.detail = `${lastCmp} 每日價 ${f.dailyPts.get(lastCmp)} 與積金局官方價 ${f.official.get(lastCmp)} 相差 ${(diff * 100).toFixed(2)}%`; } }
    // (2) 單日異常跳動：相隔不超過 4 日的兩個每日價相差超過 20%
    const dd = [...f.dailyPts.keys()].sort().slice(-200);
    for (let i = 1; i < dd.length && !q.issue; i++) {
      const r = f.dailyPts.get(dd[i]) / f.dailyPts.get(dd[i - 1]) - 1;
      if (Math.abs(r) > QC.jump && (Date.parse(dd[i]) - Date.parse(dd[i - 1])) / 86400000 <= 4) { q.issue = 'jump'; q.detail = `${dd[i]} 單日變動 ${(r * 100).toFixed(1)}%`; }
    }
    // (3) 價格停滯：股票基金最近連續 8 個每日價完全相同
    if (!q.issue && isEquity(f.name, zhMap.get(f.key)) && dd.length >= QC.frozen && new Set(dd.slice(-QC.frozen).map(d => f.dailyPts.get(d))).size === 1) { q.issue = 'frozen'; q.detail = `最近 ${QC.frozen} 個每日價完全相同（${dd[dd.length - 1]}）`; }
    return { key: f.key, base: baseKeyOf(f.provider, f.name), provider: f.provider, name: f.name, zh: zhMap.get(f.key) || '', month,
      pts: f.pts, official: f.official, firstD: dates[0], firstV: f.pts.get(dates[0]), lastD: dates[dates.length - 1], lastV: f.pts.get(dates[dates.length - 1]), q, hasDaily: f.dailyPts.size > 0,
      lastDaily: f.dailyPts.size ? [...f.dailyPts.keys()].sort().pop() : null, offYm: new Set([...f.official.keys()].map(d => d.slice(0, 7))) };
  });
  const links = linkRenames(funds);
  links.forEach(l => console.log(`    ↪ 基金改名接駁｜${l}`));
  const all = funds.filter(f => !f.mergedInto);
  // 已停止更新的舊基金（比同公司最新日期落後超過 75 日）標記為 stale：不參與排名，但保留作「已停止」提示
  const newest = {};
  all.forEach(f => { if (!newest[f.provider] || f.lastD > newest[f.provider]) newest[f.provider] = f.lastD; });
  all.forEach(f => { f.stale = DAYS(f.lastD, newest[f.provider]) > 75; });
  return all;
}
function statM(rets) {
  let eq = 1, peak = 1, mdd = 0;
  for (const r of rets) { eq *= 1 + r; if (eq > peak) peak = eq; else if (1 - eq / peak > mdd) mdd = 1 - eq / peak; }
  const yrs = rets.length / 12;
  return { ann: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : null, mdd, total: eq - 1 };
}
const tailStat = (rets, n) => rets.length >= n ? statM(rets.slice(-n)) : null;

function buildRotation() {
  const funds = loadFunds();
  const curYm = hkDate().slice(0, 7);
  const out = { updated: new Date().toISOString(), rule: RULE, providers: {} };
  for (const prov of [...new Set(funds.map(f => f.provider))]) {
    const allP = funds.filter(f => f.provider === prov), fs_ = allP.filter(f => !f.stale);
    // 同一基金多個類別只取一個參與排名（優先 A／D／N 類）
    const seen = new Set();
    const eq = fs_.filter(f => isEquity(f.name, f.zh)).sort((a, b) => a.name < b.name ? -1 : 1).filter(f => !seen.has(f.base) && seen.add(f.base));
    const cash = fs_.find(f => /conservative/i.test(f.name)) || null;
    const caf = fs_.find(f => /core accumulation/i.test(f.name)) || null;
    const allYm = [...new Set(fs_.flatMap(f => [...f.month.keys()]))].sort();
    if (!allYm.length || eq.length < 3) continue;
    const yms = []; for (let ym = allYm[0]; ym < curYm; ym = ymAdd(ym, 1)) yms.push(ym); // 連續月份，不包括未完結的當月
    const L = RULE.look;
    const momAt = (f, k) => f.month.has(yms[k]) && f.month.has(yms[k - L]) ? f.month.get(yms[k]) / f.month.get(yms[k - L]) - 1 : null;
    // 價格未通過核對的基金不納入現時排名（過往成績的模擬不受影響）
    const flagged = eq.filter(f => f.q.issue);
    const rankAt = (k, strict) => eq.filter(f => !strict || !f.q.issue).map(f => ({ f, s: momAt(f, k) })).filter(x => x.s != null).sort((a, b) => b.s - a.s);
    // 回測用的排名：包括之後已終止的基金（避免「倖存者偏差」：當年有得揀、後來終止的基金都要計入）
    const seenH = new Set();
    const eqHist = allP.filter(f => isEquity(f.name, f.zh)).sort((a, b) => (a.stale - b.stale) || (a.name < b.name ? -1 : 1)).filter(f => !seenH.has(f.base) && seenH.add(f.base));
    const rankHist = k => eqHist.map(f => ({ f, s: momAt(f, k) })).filter(x => x.s != null).sort((a, b) => b.s - a.s);
    // 最新可用月份：至少六成股票基金已有該月價格（積金局每月數據會遲兩三星期）
    let kNow = -1;
    // 月份要「完結」先可以出名單：同公司已有該月之後的價格（每日數據），或已有積金局該月官方價。
    // 否則月初第一次運行時，最新價可能只係 11 月 27 日，會被當成 11 月底價提早發出，之後 30 日價格到咗名次可能已經唔同
    const lastDayYm = ym => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
    const newestAny = fs_.reduce((m, f) => f.lastD > m ? f.lastD : m, '');
    const monthFinal = ym => newestAny > lastDayYm(ym) || eq.filter(f => f.offYm.has(ym)).length >= Math.ceil(eq.length * 0.6);
    for (let k = yms.length - 1; k >= L; k--) { if (monthFinal(yms[k]) && rankAt(k).length >= Math.max(3, Math.ceil(eq.length * 0.6))) { kNow = k; break; } }
    if (kNow < 0) continue;
    const ranked = rankAt(kNow, true);
    const pickOf = list => list.slice(0, RULE.top).map(x => RULE.abs && x.s <= 0 ? null : x.f);
    const picks = pickOf(ranked);
    while (picks.length < RULE.top) picks.push(null);
    const fundRef = f => f ? { key: f.key, base: f.base, name: f.name, zh: f.zh } : null;

    // 過去成績：每個「有足夠數據的月底」按規則揀基金，持有至下一個有足夠數據的月底。
    // 中間如有缺數據的月份（例如積金局某月檔案未能下載），不會中斷：該段回報平均攤分到各月，並把缺少的月份記錄下來。
    const rets = [], cafR = [], ewR = [], months = [], hist = [], gaps = [];
    // 按規則持倉：已持有的基金只要仍在頭 buf 名之內而且升幅為正就繼續持有；空出的名額由第 1 名起補入
    const nextHold = (held, r) => {
      const rankOf = new Map(r.map((x, j) => [x.f, j + 1])), momOf = new Map(r.map(x => [x.f, x.s]));
      const next = held.filter(f => f && rankOf.has(f) && rankOf.get(f) <= RULE.buf && (!RULE.abs || momOf.get(f) > 0)).slice(0, RULE.top);
      for (const x of r) { if (next.length >= RULE.top) break; if (next.includes(x.f)) continue; if (RULE.abs && x.s <= 0) break; next.push(x.f); }
      while (next.length < RULE.top) next.push(null);
      return next;
    };
    let simHeld = [], delayN = 0, delayCov = 0;
    const dec = []; for (let k = 12; k <= kNow; k++) if (rankHist(k).length >= 4) dec.push(k);
    // 某段期間內終止的基金：用它最後一個價計到終止為止，之後當作現金（0%）。不可以預先知道它會終止而剔走它
    const sortedD = new Map();
    const priceUpTo = (f, d) => { let ds = sortedD.get(f); if (!ds) { ds = [...f.pts.keys()].sort(); sortedD.set(f, ds); } let v = null; for (const x of ds) { if (x <= d) v = f.pts.get(x); else break; } return v; };
    for (let i = 0; i < dec.length - 1; i++) {
      const k = dec[i], n = dec[i + 1], m = n - k;
      for (let g = k + 1; g < n; g++) gaps.push(yms[g]);
      const r = rankHist(k); // 只用第 k 個月底或之前已知的資料（不會因為基金之後終止而剔走）
      if (r.length < 4) continue;
      // 測試用：RADAR_DELAY_DAYS＝月底後幾日才完成轉換（用該日或之前最後一個每日價）；正式運行為 0
      const pAt = (f, kk) => DELAY ? priceUpTo(f, addDays(lastDayYm(yms[kk]), DELAY)) : (f.month.get(yms[kk]) ?? priceUpTo(f, lastDayYm(yms[kk])));
      const fwd = f => pAt(f, n) / pAt(f, k) - 1;
      const has = f => f && f.month.has(yms[k]) && f.month.has(yms[n]);
      if (DELAY) { delayN++; if (r.some(x => [...x.f.pts.keys()].some(d => d > lastDayYm(yms[k]) && d <= addDays(lastDayYm(yms[k]), DELAY)))) delayCov++; }
      const pk = nextHold(simHeld, r); simHeld = pk;
      const split = R => Math.pow(1 + R, 1 / m) - 1; // 跨多個月時攤分為每月回報
      const legs = pk.map(f => f ? fwd(f) : (has(cash) ? fwd(cash) : 0));
      // 測試用：RADAR_W＝按名次分配的比例（例如 0.7,0.3：名次較前的一隻佔 70%）；正式運行為平均分配
      let rotP = mean(legs);
      if (W.length === RULE.top) { const ri = new Map(r.map((x, j) => [x.f, j])); const ord = pk.map((f, i) => i).sort((a, b) => (pk[a] ? ri.get(pk[a]) : 999) - (pk[b] ? ri.get(pk[b]) : 999)); rotP = ord.reduce((s, i, j) => s + W[j] * legs[i], 0) / W.reduce((a, b) => a + b, 0); }
      const rot = split(rotP), ew = split(mean(r.map(x => fwd(x.f)))), cf = split(has(caf) ? fwd(caf) : 0);
      for (let j = 1; j <= m; j++) { rets.push(rot); ewR.push(ew); cafR.push(cf); months.push(yms[k + j]); }
      hist.push({ ym: yms[k], picks: pk.map(f => f ? (f.zh || f.name) : '保守基金'), ret: +(Math.pow(1 + rot, m) - 1).toFixed(5), ew: +(Math.pow(1 + ew, m) - 1).toFixed(5), months: m }); // ret＝持有至下一期的回報；ew＝同期平均持有全部股票基金的回報
    }
    const model = nextHold(simHeld, ranked); // 一直跟足規則的話，現時的持倉
    hist.push({ ym: yms[kNow], picks: model.map(f => f ? (f.zh || f.name) : '保守基金'), ret: null });
    const perfOf = r => ({ y1: tailStat(r, 12)?.ann ?? null, y3: tailStat(r, 36)?.ann ?? null, y5: tailStat(r, 60)?.ann ?? null, all: r.length >= 12 ? statM(r).ann : null, mdd: r.length ? statM(r).mdd : null });
    let changes = 0; for (let i = 1; i < hist.length; i++) changes += hist[i].picks.filter(x => !hist[i - 1].picks.includes(x)).length;
    out.providers[prov] = {
      label: provLabel(prov), asOfYm: yms[kNow], nEquity: eq.length,
      lastDaily: fs_.map(f => f.lastDaily || '').sort().pop() || null, // 最新每日價日期（用來偵測每日數據來源停咗）
      // asOfDate＝名單所用價格的月底日期；lag＝比「上一個完整月份」落後幾多個月（0＝最新；只有每月數據的公司在月初會是 1）
      asOfDate: new Date(Date.UTC(+yms[kNow].slice(0, 4), +yms[kNow].slice(5, 7), 0)).toISOString().slice(0, 10), lag: yms.length - 1 - kNow,
      ranking: ranked.map((x, i) => ({ rank: i + 1, key: x.f.key, base: x.f.base, name: x.f.name, zh: x.f.zh, mom: +x.s.toFixed(5), ...(x.f.aliases ? { aliases: x.f.aliases } : {}) })),
      // 改名接駁：舊 key → 新 key（用戶以舊名登記的持倉自動跟隨）
      aliases: Object.fromEntries(fs_.flatMap(f => (f.aliases || []).map(a => [a, f.key]))),
      // 已停止的基金：已不在積金局最新一期名單，而且超過 20 日沒有新價格（多數已終止或合併）；保留 2 年
      ended: (() => { const lo = allP.flatMap(f => [...f.offYm]).sort().pop(), nw = allP.reduce((m, f) => f.lastD > m ? f.lastD : m, '');
        return allP.filter(f => lo && !f.offYm.has(lo) && DAYS(f.lastD, nw) > 20 && DAYS(f.lastD, nw) <= 730).map(f => ({ key: f.key, base: f.base, name: f.name, zh: f.zh, lastD: f.lastD })); })(),
      picks: picks.map(fundRef), model: model.map(fundRef), cash: fundRef(cash), caf: fundRef(caf),
      // 數據核對結果：checked＝有幾多隻股票基金的每日價已與積金局官方月底價核對；maxDiff＝最大相差；excluded＝未通過而暫不納入排名的基金
      quality: { daily: eq.some(f => f.hasDaily), checked: eq.filter(f => f.q.checked && !f.q.issue).length, total: eq.length, maxDiff: +Math.max(0, ...eq.filter(f => !f.q.issue).map(f => f.q.maxDiff)).toFixed(5),
        lastCmp: eq.map(f => f.q.lastCmp || '').sort().pop() || null,
        excluded: flagged.map(f => ({ key: f.key, base: f.base, name: f.name, zh: f.zh, issue: f.q.issue, detail: f.q.detail })) },
      perf: { months: rets.length, from: months[0] || null, to: months[months.length - 1] || null, gaps, rotation: perfOf(rets), caf: caf ? perfOf(cafR) : null, ew: perfOf(ewR),
        ...(DELAY ? { delayCoverage: delayN ? +(delayCov / delayN).toFixed(2) : 0 } : {}),
        switchesPerYear: hist.length > 12 ? +(changes / RULE.top / ((hist.length - 1) / 12)).toFixed(1) : null },
      history: hist, // 由有數據開始的全部紀錄（網頁按年份顯示）
    };
  }
  writeJson(process.env.RADAR_ROT_FILE || 'rotation.json', out); // 測試時寫入另一個檔，不影響正式名單
  const ps = Object.values(out.providers);
  console.log(`  ✔ 每月強弱名單：${ps.length} 間公司`);
  ps.forEach(x => { if (x.perf.gaps.length) console.log(`    ⚠ ${x.label}：以下月份缺少足夠的月底價，過往成績以前後月份推算：${x.perf.gaps.join('、')}`); });
  ps.forEach(x => x.quality.excluded.forEach(e => console.log(`    ⚠ ${x.label}｜${e.zh || e.name}：價格未通過核對，暫不納入排名（${e.detail}）`)));
  ps.forEach(x => console.log(`    ${x.label}（${x.asOfYm}）：${x.picks.map(f => f ? (f.zh || f.name) : '保守基金').join('、')}｜輪動近1年 ${pctS(x.perf.rotation.y1)}、近3年年率 ${pctS(x.perf.rotation.y3)}`));
  return out;
}

// =====================================================================
// 2. ETF 資訊提示：跌穿 200 天線、由一年高位回落 20%／30%
// =====================================================================
// 提示只陳述事實及回測數字，不叫用戶買賣；實際轉換只由每月名單決定
const EVENT_TEXT = {
  BREAK200: '回測（約 24 年、29 隻 ETF）：跌穿 200 天線之後 6 個月的上升比率約 69%，與平時（68%）相若，所以這不是「將會下跌」的訊號。跌穿後離場的做法，歷史上把最大跌幅由約 44% 減至約 24%，但年回報亦由約 6.1% 降至約 4.3%。',
  DD20: '回測（約 24 年、15 隻股票 ETF）：由一年高位回落 20% 之後 12 個月，上升比率 78%（平時 72%）、平均 +19%；但入市後一年內中位數再跌約 7%，最差一成的情況再跌約四成，回到高位的時間中位數約 18 個月。',
  DD30: '回測（約 24 年、15 隻股票 ETF）：由一年高位回落 30% 之後 12 個月，上升比率 80%（平時 72%）、平均 +30%；但入市後一年內中位數再跌約 7%，最差一成的情況再跌約四成，回到高位的時間中位數約 23 個月。大跌的次數很少，數字只供參考。',
};
const EVENT_TITLE = { BREAK200: '連續 3 日收市低於 200 天線', DD20: '由一年高位回落超過 20%', DD30: '由一年高位回落超過 30%' };
function buildEtfAlerts() {
  const prev = readJson('etf_alerts.json', { states: {}, events: [] }) || { states: {}, events: [] };
  const by = new Map();
  readCsv('benchmarks.csv').forEach(r => { const c = +r.close; if (!(c > 0)) return; if (!by.has(r.symbol)) by.set(r.symbol, { name: '', rows: [] }); const b = by.get(r.symbol); if (r.name) b.name = r.name; b.rows.push({ d: r.date, c, days: +r.days || 1 }); });
  const states = {}, events = (prev.events || []).filter(e => (Date.now() - Date.parse(e.date)) / 86400000 <= 21);
  const have = new Set(events.map(e => e.id));
  for (const [sym, b] of by) {
    b.rows.sort((x, y) => x.d < y.d ? -1 : 1);
    const daily = b.rows.filter(r => r.days === 1);
    if (daily.length < 205) continue;
    const c = daily.map(r => r.c), n = c.length, last = daily[n - 1];
    const smaAt = i => { let s = 0; for (let k = i - 199; k <= i; k++) s += c[k]; return s / 200; };
    let streak = 0; for (let i = n - 1; i >= 200 && c[i] < smaAt(i); i--) streak++;
    const sma = smaAt(n - 1), below = streak >= 3 || c[n - 1] < sma * 0.97;
    const cut = new Date(Date.parse(last.d) - 365 * 86400000).toISOString().slice(0, 10);
    const hi = Math.max(...b.rows.filter(r => r.d >= cut).map(r => r.c)), dd = last.c / hi - 1;
    const ps = prev.states?.[sym] || {};
    // 回落級別：跌穿 20%／30% 觸發；回升至跌幅減半（10%／15%）才重新計算
    let lvl = ps.ddLevel || 0;
    if (lvl === 30 && dd > -0.15) lvl = dd <= -0.20 ? 20 : 0;
    if (lvl === 20 && dd > -0.10) lvl = 0;
    const newLvl = dd <= -0.30 ? 30 : dd <= -0.20 ? Math.max(lvl, 20) : lvl;
    const push = type => { const id = `${sym}|${type}|${last.d}`; if (!have.has(id)) { have.add(id); events.push({ id, symbol: sym, name: b.name || sym, type, date: last.d, close: +last.c.toFixed(4), sma200: +sma.toFixed(4), dd: +dd.toFixed(4) }); } };
    if (ps.below200 != null) { // 第一次運行只記錄狀態，不補發舊事件
      if (below && !ps.below200) push('BREAK200');
      if (newLvl > (ps.ddLevel || 0)) push(newLvl === 30 ? 'DD30' : 'DD20');
    }
    states[sym] = { name: b.name || sym, date: last.d, close: +last.c.toFixed(4), sma200: +sma.toFixed(4), below200: below, streak, dd: +dd.toFixed(4), ddLevel: newLvl };
  }
  writeJson('etf_alerts.json', { updated: new Date().toISOString(), states, events });
  console.log(`  ✔ ETF 資訊提示：追蹤 ${Object.keys(states).length} 隻；現時低於 200 天線 ${Object.values(states).filter(s => s.below200).length} 隻；近 21 日事件 ${events.length} 項`);
  return { states, events };
}

// =====================================================================
// 3. 個人化訊號（網頁 index.html 內有相同邏輯）
// =====================================================================
function accountSignals(acc, prov) {
  const top = RULE.top, buf = RULE.buf, rk = prov.ranking, picks = prov.picks;
  const nm = x => x ? (x.zh || x.name) : '';
  const cashName = prov.cash ? nm(prov.cash) : '保守基金';
  const allCash = picks.every(x => !x);
  const held = (acc.funds || []).map(h => {
    const r = rk.find(x => x.key === h.key) || rk.find(x => x.base === h.base) || rk.find(x => (x.aliases || []).includes(h.key));
    const isCash = prov.cash && (prov.cash.key === h.key || prov.cash.base === h.base);
    const ended = !r && (prov.ended || []).find(x => x.key === h.key || x.base === h.base);
    return { ...h, r, isCash, ended };
  });
  const heldBases = new Set(held.map(h => h.r ? h.r.base : h.base));
  // 空出的名額：最多持有 top 隻；仍可保留的持倉（頭 buf 名內而且升幅為正）佔去名額，其餘名額由頭 top 名之中未持有的基金補上
  const kept = new Set(held.filter(h => h.r && h.r.rank <= buf && h.r.mom > 0).map(h => h.r.base)).size;
  const slots = Math.max(0, top - kept);
  const want = picks.filter(Boolean).filter(x => !heldBases.has(x.base)).slice(0, slots);
  const dest = want.length ? `可考慮轉往 ${want.map(nm).join('、')}` : slots === 0 ? '可考慮併入已持有的入選基金' : `按規則這部分轉往${cashName}`;
  const lines = []; let level = 'ok';
  const up = l => { if (l === 'red' || (l === 'yellow' && level === 'ok')) level = l; };
  for (const h of held) {
    const label = `${h.label || (h.r ? nm(h.r) : h.key)}${h.pct ? ` ${h.pct}%` : ''}`;
    if (h.r) {
      const at = `（排第 ${h.r.rank}，6個月 ${pctS(h.r.mom)}）`;
      if (allCash) { lines.push(`🔴 ${label}${at}：連最強的股票基金 6 個月升幅都是負數，按規則這部分轉往${cashName}。`); up('red'); }
      else if (h.r.rank <= buf && h.r.mom <= 0) { lines.push(`🔴 ${label}${at}：升幅為負，${dest}。`); up('red'); }
      else if (h.r.rank <= top) lines.push(`✅ ${label}${at}：在頭 ${top} 名之內，不用轉換。`);
      else if (h.r.rank <= buf) { lines.push(`🟡 ${label}${at}：已跌出頭 ${top} 名，但仍在頭 ${buf} 名之內，暫時不用轉換。`); up('yellow'); }
      else { lines.push(`🔴 ${label}${at}：已跌出頭 ${buf} 名，${dest}。`); up('red'); }
    } else if (h.ended) {
      lines.push(`⚠️ ${label}：自 ${h.ended.lastD} 起已沒有新價格，亦已不在積金局最新名單，可能已終止、合併或改名。請向受託人查詢，並到網頁更新持倉後再把設定貼給我。`); up('yellow');
    } else if ((prov.quality?.excluded || []).some(x => x.key === h.key || x.base === h.base)) {
      lines.push(`⚠️ ${label}：價格數據未通過核對，本月暫不納入排名，待數據核實後再看。`); up('yellow');
    } else if (h.isCash) {
      if (allCash) lines.push(`✅ ${label}：按規則現時正是持有保守基金。`);
      else lines.push(`ℹ️ ${label}：按規則現時持有的是股票基金（${picks.filter(Boolean).map(nm).join('、')}）。`);
    } else lines.push(h.eq ? `ℹ️ ${label}：價格數據不足（需要最近 6 個月的月底價齊備），本月暫未納入排名。` : `ℹ️ ${label}：不屬股票基金，不參與強弱排名。`);
  }
  return { level, lines, want, allCash, dest };
}
const dataAge = prov => Math.max(0, Math.round((Date.parse(hkDate()) - Date.parse(prov.asOfDate)) / 86400000));
// 名單是否過時：最新月份未齊備（lag ≥ 1），或者價格已超過 45 日（例如數據更新停了）
const isStale = prov => prov.lag >= 1 || dataAge(prov) > 45;
function qualityNote(prov) {
  const q = prov.quality; if (!q) return '';
  const ex = q.excluded.length ? `⚠️ ${q.excluded.map(e => e.zh || e.name).join('、')} 的價格未通過核對，暫不納入排名。` : '';
  if (!q.daily) return ex + '數據來源：積金局每月官方價格。';
  return ex + (q.checked ? `數據核對：${q.checked}／${q.total} 隻股票基金的每日價已與積金局官方月底價（${q.lastCmp}）核對，最大相差 ${(q.maxDiff * 100).toFixed(2)}%。` : '數據核對：暫時未有可與積金局官方價同日比較的數據。');
}
function listMessage(acc, prov) {
  const nm = x => x ? (x.zh || x.name) : '';
  const sig = accountSignals(acc, prov);
  const icon = { red: '📊', yellow: '📊', ok: '✅' }[sig.level];
  const age = dataAge(prov);
  const L = [`${icon} <b>${esc(prov.label)}｜${ymLabel(prov.asOfYm)}底強弱名單</b>`, `價格截至 ${prov.asOfDate}（約 ${age} 日前）`];
  if (isStale(prov)) L.push(`⚠️ 這間公司最新一個月的價格仍未齊備，以下是${prov.lag >= 2 || age > 75 ? '較舊' : '上一期'}的名單，期間走勢可能已經改變，暫時只供參考。`);
  else if (age > 20) L.push(`⚠️ 這間公司只有每月數據，名單所用的價格已是約 ${age} 日前，期間走勢可能已經改變。`);
  L.push('');
  L.push(`頭 ${RULE.buf} 名股票基金（6 個月升幅）：`);
  prov.ranking.slice(0, RULE.buf).forEach(x => L.push(`${x.rank}. ${esc(nm(x))}（${pctS(x.mom)}）${x.mom <= 0 ? ' ← 升幅為負' : x.rank > RULE.top ? ' ← 已持有的可繼續持有' : ' ← 入選'}`));
  L.push(`規則：買入只揀頭 ${RULE.top} 名；已持有的基金跌出頭 ${RULE.buf} 名才換。`);
  if (sig.allCash) L.push(`（全部為負數 → 按規則持有${esc(prov.cash ? nm(prov.cash) : '保守基金')}）`);
  L.push('', '你的持倉：');
  // 數據滯後時只列出當時名次，不寫成轉換訊號
  sig.lines.forEach(l => L.push(esc(isStale(prov) ? l.replace(/^(🔴|🟡|✅)/, 'ℹ️').replace(/，可考慮轉往[^。]*。/, '。') : l)));
  L.push('');
  if (isStale(prov)) L.push('ℹ️ 數據滯後，暫不作轉換訊號；最新一個月的價格齊備後會再發一次。');
  else L.push(sig.level === 'red' ? '🔴 本月有轉換訊號。轉換後請到網頁更新持倉，再把新設定貼給我。' : sig.level === 'yellow' ? '🟡 本月不用轉換；有持倉已跌出頭 2 名但仍在頭 3 名內，或有其他需要留意的地方（見上）。' : '✅ 本月不用轉換。');
  const qn = qualityNote(prov); if (qn) L.push('', qn);
  L.push('', DISCLAIMER, '不想再收？回覆「停止」。');
  return L.join('\n');
}

// =====================================================================
// 4. Telegram
// =====================================================================
async function tg(method, body) {
  if (MOCK) {
    if (method === 'getUpdates') { try { return { ok: true, result: JSON.parse(fs.readFileSync(`${MOCK}/updates.json`, 'utf8')).filter(u => u.update_id >= (body.offset || 0)) }; } catch (e) { return { ok: true, result: [] }; } }
    if (method === 'getMe') return { ok: true, result: { username: 'mock_mpf_bot' } };
    fs.appendFileSync(`${MOCK}/sent.jsonl`, JSON.stringify({ method, ...body }) + '\n');
    return { ok: true };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    return await res.json();
  } catch (e) { return { ok: false, description: e.message }; }
}
// 回傳 'ok'｜'gone'（用戶已封鎖 bot 或帳戶不存在）｜'fail'（暫時性錯誤，下次運行再試）
async function sendRaw(chatId, text) {
  // Telegram 每則訊息上限 4096 字；太長（例如用戶多時的「用戶」名單）按行分開幾則發
  if (text.length > 3900) {
    const parts = []; let cur = '';
    for (const line of text.split('\n')) { if (cur && cur.length + line.length + 1 > 3900) { parts.push(cur); cur = ''; } cur += (cur ? '\n' : '') + line.slice(0, 3900); }
    if (cur) parts.push(cur);
    let worst = 'ok';
    for (const t of parts) { const s = await sendRaw(chatId, t); if (s === 'gone') return 'gone'; if (s === 'fail') worst = 'fail'; }
    return worst;
  }
  const r = await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
  if (r.ok) return 'ok';
  console.log(`  ⚠ 發送失敗（${String(chatId).slice(0, 3)}…）：${r.description || ''}`);
  return r.error_code === 403 || /blocked|deactivated|chat not found/i.test(r.description || '') ? 'gone' : 'fail';
}
const send = async (chatId, text) => (await sendRaw(chatId, text)) !== 'gone';

// ---------- 加密的用戶資料 ----------
const SUBS_FILE = 'subscribers.enc';
const subsKey = () => crypto.scryptSync(SUBS_KEY, 'mpf-radar-subscribers-v1', 32);
function loadSubs() {
  if (!fs.existsSync(p(SUBS_FILE))) return { offset: 0, users: {} };
  const raw = Buffer.from(fs.readFileSync(p(SUBS_FILE), 'utf8').trim(), 'base64');
  const dec = crypto.createDecipheriv('aes-256-gcm', subsKey(), raw.subarray(0, 12));
  dec.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([dec.update(raw.subarray(28)), dec.final()]).toString('utf8')); // 密碼不符會在此拋出錯誤
}
function saveSubs(state) {
  const iv = crypto.randomBytes(12), enc = crypto.createCipheriv('aes-256-gcm', subsKey(), iv);
  const body = Buffer.concat([enc.update(JSON.stringify(state), 'utf8'), enc.final()]);
  fs.writeFileSync(p(SUBS_FILE), Buffer.concat([iv, enc.getAuthTag(), body]).toString('base64') + '\n');
}

// ---------- 設定碼（由網頁「複製設定，貼給 Telegram bot」產生） ----------
// 格式：MPF1|受託人:基金key=百分比,基金key=百分比|受託人:…|eca=2026
function parseSettings(text, rot) {
  const parts = text.trim().split('|').map(s => s.trim()).filter(Boolean);
  if (parts.shift() !== 'MPF1') return { error: '設定碼格式不正確。請到網頁按「複製設定，貼給 Telegram bot」，再整段貼上。' };
  const sig = readJson('signals.json', { funds: [] }) || { funds: [] };
  const known = new Map((sig.funds || []).map(f => [f.key, f]));
  const zh = new Map(); Object.entries(readJson('fund_names.json', {}) || {}).forEach(([pv, m]) => Object.entries(m || {}).forEach(([en, z]) => zh.set(keyOf(pv, en), z)));
  const accounts = []; let eca = null;
  for (const part of parts) {
    const m = part.match(/^eca=(\d{4})$/); if (m) { eca = +m[1]; continue; }
    const i = part.indexOf(':'); if (i < 1) continue;
    const prov = part.slice(0, i);
    if (!/^[a-z]+$/.test(prov) || !rot.providers[prov]) return { error: `未能辨認強積金公司「${esc(prov.slice(0, 20))}」，或該公司暫時未有足夠數據。` };
    const funds = [];
    for (const kv of part.slice(i + 1).split(',')) {
      const mm = kv.trim().match(/^([a-z0-9_]{3,120})=(\d{1,3}(?:\.\d+)?)$/); if (!mm) continue;
      const key = mm[1], f = known.get(key);
      if (!key.startsWith(prov + '_')) continue;
      const name = f ? f.name : key.slice(prov.length + 1);
      const dup = funds.find(x => x.key === key); // 同一隻基金重複出現：百分比相加，只留一行
      if (dup) { dup.pct = Math.min(100, +(dup.pct + +mm[2]).toFixed(1)); continue; }
      funds.push({ key, base: f ? baseKeyOf(prov, f.name) : key, label: zh.get(key) || name, pct: Math.min(100, +mm[2]), eq: isEquity(name, zh.get(key)) });
    }
    const tot = funds.reduce((s, x) => s + x.pct, 0);
    if (tot > 100.5) return { error: `${provLabel(prov)} 的百分比合共 ${+tot.toFixed(1)}%，超過 100%。請到網頁修改持倉後再複製設定。` };
    if (funds.length) accounts.push({ provider: prov, funds: funds.slice(0, 20) });
  }
  if (!accounts.length) return { error: '設定碼內沒有可辨認的基金。請到網頁重新揀選基金後再複製。' };
  return { accounts: accounts.slice(0, 4), eca };
}

const HELP = [
  '我可以按你的持倉，每月發一次「強弱名單」，並在相關 ETF 跌穿 200 天線或大幅回落時通知你。', '',
  '<b>設定／更新持倉</b>：到網頁揀選公司及基金 → 按「複製設定，貼給 Telegram bot」→ 把整段貼給我。',
  '<b>名單</b>：即時查看本月名單', '<b>狀態</b>：查看已登記的持倉', '<b>暫停</b>／<b>恢復</b>：暫停或恢復提醒',
  '<b>已搬</b>：今年已用過僱員自選安排，不用再提「外面觀察」', '<b>停止</b>：停止提醒並刪除你的資料',
].join('\n');
const ADMIN_HELP = '\n\n<b>管理員指令</b>\n用戶：查看所有登記用戶\n移除 編號：移除某用戶\n暫停用戶 編號／恢復用戶 編號';
const isAdmin = id => ADMIN && String(id) === ADMIN;
const userLine = (u, i) => `${i + 1}. ${esc(u.name || '')}${u.username ? ` @${esc(u.username)}` : ''}｜${(u.accounts || []).map(a => `${provLabel(a.provider)} ${a.funds.length} 隻`).join('、') || '未設定持倉'}｜登記 ${u.registeredAt?.slice(0, 10) || ''}｜更新 ${u.updatedAt?.slice(0, 10) || '—'}${u.paused ? '｜已暫停' : ''}`;

async function handleMessage(state, msg, rot) {
  const id = String(msg.chat.id), text = String(msg.text || '').trim(), u = state.users[id];
  const reply = t => send(id, t);
  const first = text.split(/\s+/)[0].toLowerCase();
  const arg = text.split(/\s+/).slice(1).join(' ').trim();

  if (!u) {
    const okInvite = !INVITE || isAdmin(id) || text.toLowerCase() === INVITE.toLowerCase() || arg.toLowerCase() === INVITE.toLowerCase();
    if (!okInvite) { if (first === '/start') await reply('你好。這個 bot 只供受邀用戶使用，請輸入邀請碼。'); return; } // 沒有邀請碼的人，其他訊息一律不回應
    state.users[id] = { name: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').slice(0, 60), username: (msg.from?.username || '').slice(0, 40), registeredAt: new Date().toISOString(), accounts: [], lastMonthly: {}, seen: [] };
    await reply('✅ 登記成功。\n\n' + HELP + (isAdmin(id) ? ADMIN_HELP : '') + (SITE_URL ? `\n\n網頁：${SITE_URL}` : '') + '\n\n' + DISCLAIMER);
    // 剛登記：只有「/start」或邀請碼本身才到此為止；其他內容（設定碼、指令）繼續處理
    if (first === '/start' || (INVITE && text.toLowerCase() === INVITE.toLowerCase())) return;
  }
  const user = state.users[id];
  user.name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').slice(0, 60) || user.name;
  user.username = (msg.from?.username || user.username || '').slice(0, 40);

  if (/^MPF1\|/.test(text)) {
    const r = parseSettings(text, rot);
    if (r.error) return void await reply('⚠️ ' + r.error);
    user.accounts = r.accounts; user.updatedAt = new Date().toISOString(); user.paused = false;
    if (r.eca) user.ecaYear = r.eca;
    await reply(`✅ 已更新你的持倉：${r.accounts.map(a => `${provLabel(a.provider)}（${a.funds.length} 隻）`).join('、')}。以下是現時的名單。`);
    for (const a of user.accounts) { const pv = rot.providers[a.provider]; await send(id, listMessage(a, pv)); if (!isStale(pv)) user.lastMonthly[a.provider] = pv.asOfYm; }
    return;
  }
  if (['/stop', '停止', '停止提醒', 'stop'].includes(first)) { delete state.users[id]; return void await reply('已停止提醒，並已刪除你的持倉資料。想再用的話，重新傳訊息給我即可。'); }
  if (['/pause', '暫停'].includes(first)) { user.paused = true; return void await reply('已暫停提醒，持倉設定仍然保留。回覆「恢復」即可繼續。'); }
  if (['/resume', '恢復'].includes(first)) { user.paused = false; return void await reply('已恢復提醒。'); }
  if (['/moved', '已搬'].includes(first)) { user.ecaYear = hkNow().getUTCFullYear(); return void await reply(`已記錄：${user.ecaYear} 年已用過僱員自選安排，今年不會再發「外面觀察」。`); }
  if (['/list', '名單'].includes(first)) {
    if (!user.accounts.length) return void await reply('你未設定持倉。' + (SITE_URL ? `請到 ${SITE_URL} ` : '請到網頁') + '揀選基金後，按「複製設定，貼給 Telegram bot」再貼給我。');
    for (const a of user.accounts) if (rot.providers[a.provider]) await send(id, listMessage(a, rot.providers[a.provider]));
    return;
  }
  if (['/status', '狀態'].includes(first)) {
    const L = user.accounts.length ? user.accounts.map(a => `<b>${esc(provLabel(a.provider))}</b>\n` + a.funds.map(f => `• ${esc(f.label)} ${f.pct}%`).join('\n')) : ['未設定持倉。'];
    return void await reply(L.join('\n\n') + `\n\n提醒：${user.paused ? '已暫停' : '開啟'}${user.ecaYear === hkNow().getUTCFullYear() ? '｜今年已用僱員自選安排' : ''}`);
  }
  if (isAdmin(id)) {
    const ids = Object.keys(state.users), pick = a => { const n = parseInt(a, 10); return n >= 1 && n <= ids.length ? ids[n - 1] : ids.find(x => x === a || ('@' + (state.users[x].username || '')).toLowerCase() === a.toLowerCase()); };
    if (['/users', '用戶'].includes(first)) return void await reply(`共 ${ids.length} 位登記用戶：\n\n` + ids.map((x, i) => userLine(state.users[x], i)).join('\n'));
    if (['/remove', '移除'].includes(first)) { const t = pick(arg); if (!t || t === id) return void await reply('找不到這位用戶（請用「用戶」名單內的編號）。'); const nmx = state.users[t].name; delete state.users[t]; await send(t, '管理員已停止你的提醒服務。'); return void await reply(`已移除 ${esc(nmx)}。`); }
    if (['暫停用戶', '恢復用戶'].includes(first)) { const t = pick(arg); if (!t) return void await reply('找不到這位用戶。'); state.users[t].paused = first === '暫停用戶'; return void await reply(`已${first.slice(0, 2)} ${esc(state.users[t].name)} 的提醒。`); }
  }
  await reply(HELP + (isAdmin(id) ? ADMIN_HELP : ''));
}

async function poll(state, rot) {
  const r = await tg('getUpdates', { offset: state.offset || 0, timeout: 0, allowed_updates: ['message'] });
  if (!r.ok) { console.log('  ⚠ 讀取 Telegram 訊息失敗：' + (r.description || '')); return 0; }
  let n = 0;
  for (const up of r.result || []) {
    state.offset = up.update_id + 1;
    const m = up.message;
    if (!m || m.chat?.type !== 'private' || !m.text) continue;
    try { await handleMessage(state, m, rot); n++; } catch (e) { console.log('  ⚠ 處理訊息出錯：' + e.message); }
  }
  console.log(`  ✔ 已處理 ${n} 則訊息；登記用戶 ${Object.keys(state.users).length} 位`);
  return n;
}

async function sendAll(state, rot) {
  const alerts = readJson('etf_alerts.json', { events: [], states: {} }) || { events: [] };
  const sig = readJson('signals.json', { funds: [] }) || { funds: [] };
  const etfOf = new Map(); (sig.funds || []).forEach(f => { if (f.etf && f.etf.matched) { etfOf.set(f.key, f.etf); etfOf.set(baseKeyOf(f.provider, f.name), f.etf); } });
  const year = hkNow().getUTCFullYear();
  let sent = 0;
  for (const [id, u] of Object.entries(state.users)) {
    if (u.paused || !(u.accounts || []).length) continue;
    u.lastMonthly = u.lastMonthly || {}; u.seen = u.seen || [];
    let alive = true;
    // (a) 每月名單：每間公司每個月份只發一次
    for (const a of u.accounts) {
      const pv = rot.providers[a.provider]; if (!pv || isStale(pv) || u.lastMonthly[a.provider] === pv.asOfYm) continue; // 數據滯後的月份不主動發出，等最新月份齊備
      const st = await sendRaw(id, listMessage(a, pv)); if (st === 'gone') { alive = false; break; }
      if (st === 'ok') { u.lastMonthly[a.provider] = pv.asOfYm; sent++; } // 發送失敗不記錄，下次運行會再試
    }
    if (!alive) { delete state.users[id]; console.log('  ℹ 有用戶已封鎖 bot，已自動移除'); continue; }
    // (b) ETF 資訊提示：只發登記之後發生、而且未發過的事件
    const mine = new Map(); // symbol → [基金名稱]
    u.accounts.forEach(a => a.funds.forEach(f => { const e = etfOf.get(f.key) || etfOf.get(f.base); if (e) { if (!mine.has(e.symbol)) mine.set(e.symbol, []); mine.get(e.symbol).push(f.label); } }));
    for (const ev of alerts.events || []) {
      if (!mine.has(ev.symbol) || u.seen.includes(ev.id) || ev.date < (u.registeredAt || '').slice(0, 10)) continue;
      const funds = mine.get(ev.symbol);
      const msg = [`🟡 <b>資訊提示｜${esc(ev.name)}（${esc(ev.symbol)}）${EVENT_TITLE[ev.type]}</b>`, '',
        `與你持有的 ${funds.map(esc).join('、')} 走勢高度相似。`,
        `${ev.date}：收市 ${ev.close}，200 天線 ${ev.sma200}，距一年高位 ${pctS(ev.dd)}。`, '', EVENT_TEXT[ev.type], '',
        '這是資訊提示，不是轉換訊號；是否轉換以每月強弱名單為準。', '', DISCLAIMER].join('\n');
      const st = await sendRaw(id, msg); if (st === 'gone') { alive = false; break; }
      if (st === 'ok') { u.seen.push(ev.id); sent++; }
    }
    if (!alive) { delete state.users[id]; continue; }
    u.seen = u.seen.slice(-80);
    // (c) 外面觀察：其他公司的輪動成績長期明顯高於自己公司，而今年未用過僱員自選安排；每 180 日最多一次
    const mainProv = u.accounts[0].provider, me = rot.providers[mainProv]?.perf?.rotation;
    if (me && me.y1 != null && me.y3 != null && u.ecaYear !== year && (!u.lastWatch || (Date.now() - Date.parse(u.lastWatch)) / 86400000 >= 180)) {
      const held = new Set(u.accounts.map(a => a.provider));
      const better = Object.entries(rot.providers).filter(([k, v]) => !held.has(k) && v.perf.rotation.y1 != null && v.perf.rotation.y3 != null
        && v.perf.rotation.y1 - me.y1 >= 0.05 && v.perf.rotation.y3 - me.y3 >= 0.02).sort((a, b) => b[1].perf.rotation.y3 - a[1].perf.rotation.y3).slice(0, 3);
      if (better.length) {
        const msg = [`📌 <b>外面觀察｜與 ${esc(provLabel(mainProv))} 比較</b>`, '', '用同一個每月輪動方法計算的過往成績（近 1 年／近 3 年年率）：',
          `• ${esc(provLabel(mainProv))}（你）：${pctS(me.y1)}／${pctS(me.y3)}`,
          ...better.map(([k, v]) => `• ${esc(v.label)}：${pctS(v.perf.rotation.y1)}／${pctS(v.perf.rotation.y3)}（股票基金 ${v.nEquity} 隻）`), '',
          `你 ${year} 年未記錄用過僱員自選安排（每個曆年可把自己供款的部分一筆過轉往另一計劃一次）。`,
          '公司之間的差距有多少是運氣，數年數據分不清；過去領先不代表之後繼續領先，轉移期間資金亦會有一段時間不在市場內。是否轉移由你自行決定。', '',
          '已經轉了？回覆「已搬」，今年不再提示。', '', DISCLAIMER].join('\n');
        // 暫時發送失敗唔記錄（之前會當成已發，結果 180 日內唔會再試）
        const st = await sendRaw(id, msg);
        if (st === 'gone') { delete state.users[id]; continue; }
        if (st === 'ok') { u.lastWatch = new Date().toISOString(); sent++; }
      }
    }
  }
  // (d) 數據來源健康檢查：有每日數據的公司超過 8 日冇新價（例如網頁格式改咗、抓取失敗），每日最多通知管理員一次
  //     （今次永明就係日期格式改咗，抓取靜靜失敗咗都冇人知）
  if (ADMIN && state.healthSent !== hkDate()) {
    const bad = Object.values(rot.providers).filter(v => v.lastDaily && (Date.parse(hkDate()) - Date.parse(v.lastDaily)) / 86400000 > 8);
    if (bad.length) {
      const st = await sendRaw(ADMIN, `⚙️ <b>數據來源提示（只發給管理員）</b>\n以下公司的每日價格已超過 8 日沒有更新，可能是來源網頁改版或抓取失敗，請查看 Actions 記錄：\n${bad.map(v => `• ${esc(v.label)}：最新每日價 ${v.lastDaily}`).join('\n')}`);
      if (st === 'ok') state.healthSent = hkDate();
    }
  }
  console.log(`  ✔ 已發出 ${sent} 則提醒`);
}

// =====================================================================
// 主程式
// =====================================================================
fs.mkdirSync(DATA, { recursive: true });
if (CMD === 'build') {
  console.log('▶ 計算每月強弱名單及資訊提示');
  buildRotation();
  if (!process.env.RADAR_ROT_FILE) buildEtfAlerts();
} else if (CMD === 'poll' || CMD === 'send') {
  if ((!TOKEN && !MOCK) || !SUBS_KEY) { console.log('ℹ 未設定 TG_BOT_TOKEN 或 SUBS_KEY，略過 Telegram 個人化提醒（設定方法見說明）'); process.exit(0); }
  const rot = readJson('rotation.json');
  if (!rot || !Object.keys(rot.providers || {}).length) { console.log('ℹ 未有 data/rotation.json，請先運行 node radar.mjs build'); process.exit(0); }
  let state;
  try { state = loadSubs(); } catch (e) { console.log('✘ 無法解密 data/subscribers.enc（SUBS_KEY 與之前不同？）。為免覆蓋原有資料，今次不作任何改動。'); process.exit(1); }
  const before = JSON.stringify(state);
  console.log(CMD === 'poll' ? '▶ 讀取 Telegram 訊息' : '▶ 發出個人化提醒');
  // 中途出錯都要先儲存已發送的紀錄，否則下次運行會把同一批訊息／名單再發一次
  let crashed = null;
  try {
    await poll(state, rot); // send 之前亦先處理未讀訊息（例如「停止」）
    if (CMD === 'send') await sendAll(state, rot);
  } catch (e) { crashed = e; console.log('✘ 發送途中出錯（已發送的紀錄仍會儲存）：' + (e.stack || e.message)); }
  if (JSON.stringify(state) !== before) saveSubs(state);
  if (crashed) process.exit(1);
  // 把 bot 的用戶名寫入公開檔，讓網頁顯示「打開 Telegram」連結（只在未有時查詢一次）
  if (!readJson('bot.json')?.username) { const me = await tg('getMe', {}); if (me.ok && me.result?.username) writeJson('bot.json', { username: me.result.username }); }
} else { console.log('用法：node radar.mjs build | poll | send'); process.exit(1); }
