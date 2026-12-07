// 全港 11 大強積金受託人長線趨勢決策系統：數據抓取 ＋ 轉強轉差預警 ＋ 自動提醒
import fs from 'node:fs';

const HS_PAGES = process.env.HS_URL ? [process.env.HS_URL] : [
  'https://www.hangseng.com/en-hk/personal/insurance-mpf/e-mpf/fund-price-performance/',
  'https://www.hangseng.com/e-services/e-mpf/fund-price-performance',
];
const MPFA_LIST = process.env.MPFA_URL || 'https://www.mpfa.org.hk/en/info-centre/fund-information/monthly-fund-price/monthly-unit-prices-of-mpf-constituent-funds';
const MPFA_FILE = (mon, yy) => `https://www.mpfa.org.hk/en/-/media/files/information-centre/fund-information/monthly-fund-price/consolidated_list_for_${mon}_${yy}_read_only.xls`;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// 全港 11 大主流強積金計劃（以積金局「註冊計劃名稱」配對）
const TARGET_SCHEMES = [
  // 計劃名稱會先經 normScheme() 統一空白及各種破折號（積金局檔案內恒生用的是「–」而非「-」）
  { id: 'hangseng', label: '恒生智選', re: /hang\s*seng\s*mandatory\s*provident\s*fund\s*-\s*supertrust\s*plus/i },
  { id: 'manulife', label: '宏利環球精選', re: /manulife\s*global\s*select\s*\(mpf\)\s*scheme/i },
  { id: 'hsbc', label: '滙豐智選', re: /hsbc\s*mandatory\s*provident\s*fund\s*-\s*supertrust\s*plus/i },
  { id: 'sunlife', label: '永明彩虹', re: /sun\s*life\s*rainbow\s*mpf\s*scheme/i },
  { id: 'aia', label: '友邦精選', re: /aia\s*mpf\s*-\s*prime\s*value\s*choice/i },
  { id: 'haitong', label: '海通退休金', re: /haitong\s*mpf\s*retirement\s*fund/i },
  { id: 'bocp', label: '中銀保誠簡易', re: /boc-prudential\s*easy-choice/i },
  { id: 'bct', label: 'BCT積金之選', re: /bct\s*\(mpf\)\s*pro\s*choice/i },
  { id: 'fidelity', label: '富達退休集成', re: /fidelity\s*retirement\s*master\s*trust/i },
  // 信安800 已轉由 BCT 擔任受託人，積金局現稱「BCT MPF Scheme Series 800／BCT強積金計劃800系列」；id 維持 principal 以保留舊持倉設定
  { id: 'principal', label: 'BCT 800系列（前信安800）', re: /(principal|bct)\s*mpf\s*scheme\s*series\s*800/i },
  { id: 'bea', label: '東亞集成信託', re: /bea\s*\(mpf\)\s*master\s*trust\s*scheme/i },
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 積金局價格表解析器版本標記：舊版解析會把其他計劃的基金誤算入目標計劃，
// 首次以新版運行時（未有標記檔）會自動重建全部每月歷史，等同 backfill
const PARSER_FLAG = 'data/mpfa_parser_v2.flag';
const rebuildMonthly = !fs.existsSync(PARSER_FLAG);
const backfill = process.argv[2] === 'backfill' || rebuildMonthly;

fs.mkdirSync('data', { recursive: true });
fs.mkdirSync('debug', { recursive: true });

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
const q = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
function writeCsv(file, head, rows) {
  const text = [head.join(','), ...rows.map(r => head.map(h => q(r[h] ?? '')).join(','))].join('\n') + '\n';
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (text !== old) { fs.writeFileSync(file, text); return true; }
  return false;
}
const cleanName = s => String(s || '').replace(/\s+/g, ' ').replace(/[\^*#†]+/g, '').replace(/\s*\(note.*?\)\s*/gi, ' ').trim();
const num = s => { const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? +m[0] : NaN; };
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function parseDate(t) {
  t = String(t || '');
  let m = t.match(/(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})/i);
  if (m) return `${m[3]}-${String(MON[m[2].toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = t.match(/(\d{4})[-\/年](\d{1,2})[-\/月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

// 其他受託人的品牌名稱：出現在恒生網頁的這類基金不屬恒生計劃
const OTHER_BRAND = /manulife|\baia\b|\bbea\b|\bbct\b|fidelity|sun\s*life|principal|boc|haitong|\bhsbc\b/i;
// ---------- 1. 恒生網頁：最新每日價格 ----------
async function scrapeHangSeng() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox']
  });
  const context = await browser.newContext({
    userAgent: UA,
    locale: 'en-HK',
    timezoneId: 'Asia/Hong_Kong',
    viewport: { width: 1366, height: 900 }
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  const page = await context.newPage();
  let result = null, lastErr = '';
  for (const url of HS_PAGES) {
    try {
      console.log('  打開 ' + url);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await page.waitForTimeout(5000);
      await page.waitForFunction(() => [...document.querySelectorAll('table tr')]
        .some(tr => /\b\d{1,4}\.\d{2,4}\b/.test(tr.innerText) && /fund/i.test(tr.innerText)), null, { timeout: 60000 });

      const data = await page.evaluate(() => {
        const rows = [];
        document.querySelectorAll('table').forEach(t => {
          const headText = (t.querySelector('thead') || t.rows[0] || {}).innerText || '';
          if (!/bid|offer|price|nav/i.test(headText + ' ' + (t.caption ? t.caption.innerText : ''))) return;
          [...t.querySelectorAll('tr')].forEach(tr => {
            const cells = [...tr.querySelectorAll('th,td')].map(c => c.innerText.trim());
            const nums = cells.slice(1).filter(c => /^\$?\s*\d{1,4}(\.\d+)?$/.test(c.replace(/,/g, '')));
            if (cells.length >= 2 && nums.length && /[a-z]/i.test(cells[0])) rows.push({ name: cells[0], nums });
          });
        });
        const body = document.body.innerText;
        const m = body.match(/(unit\s*price[s]?\s*(as\s*at|as\s*of)?|valuation\s*date|dealing\s*date)[^\n]{0,45}/i);
        return { rows, dateText: m ? m[0] : '' };
      });
      if (data.rows.length) { result = data; break; }
      lastErr = '頁面未渲染價格表';
    } catch (e) {
      lastErr = e.message.split('\n')[0];
      console.log('  ⚠ ' + lastErr);
    }
  }
  await browser.close();

  if (!result) throw new Error(lastErr || '讀取恒生網頁失敗');
  let date = parseDate(result.dateText), guessed = false;
  if (!date) {
    // 網頁找不到價格日期：暫用香港今日日期（週末改為上一個星期五），主程式會再核對是否只是舊價重複
    const hk = new Date(Date.now() + 8 * 3600e3), back = { 0: 2, 6: 1 }[hk.getUTCDay()] || 0;
    date = new Date(hk.getTime() - back * 86400000).toISOString().slice(0, 10); guessed = true;
  }

  const out = [];
  const seen = new Set();
  result.rows.forEach(r => {
    const fund = cleanName(r.name);
    const bid = num(r.nums[0]), offer = num(r.nums[1] ?? r.nums[0]);
    if (!fund || !(bid > 0) || seen.has(fund)) return;
    if (OTHER_BRAND.test(fund)) return; // 恒生網頁內其他公司的基金（例如 Manulife MPF Retirement Income Fund）不屬恒生
    seen.add(fund);
    out.push({ provider: 'hangseng', guessed, date, fund, bid: bid.toFixed(4), offer: (offer > 0 ? offer : bid).toFixed(4) });
  });
  console.log(`  ✔ 恒生網頁：成功取得 ${out.length} 隻基金，價格日期 ${date}`);
  return out;
}

// ---------- 1b. 其他受託人每日價格（香港經濟日報每日價目表 ＋ 信安官網） ----------
// 註：海通暫未找到公開每日價目來源，繼續使用積金局每月數據
const DAILY_SOURCES = [
  { id: 'manulife', urls: ['https://invest.hket.com/fundmpf/daily/MPF_manulife.html'] },
  { id: 'hsbc', urls: ['https://invest.hket.com/fundmpf/daily/MPF_hsbc.html'] },
  { id: 'sunlife', urls: ['https://invest.hket.com/fundmpf/daily/MPF_sunlife.html'] },
  { id: 'aia', urls: ['https://invest.hket.com/fundmpf/daily/MPF_aia.html'] },
  { id: 'bocp', urls: ['https://invest.hket.com/fundmpf/daily/MPF_bociptl.html', 'https://invest.hket.com/fundmpf/daily/MPF_bocipam.html'] },
  // 註：經濟日報「BCT」頁（MPF_bct.html）列出的是「BCT強積金—明智之選」及「BCT強積金－易富之選」（前信安的另外兩個計劃），
  //     既不是 BCT 積金之選，亦不是 BCT 800 系列，所以不使用。BCT 積金之選及 BCT 800 系列暫時只有積金局每月數據。
  { id: 'fidelity', urls: ['https://invest.hket.com/fundmpf/daily/MPF_fidelity.html'] },
  // 東亞頁有三個計劃：只取「東亞（強積金）集成信託」的基金（名稱有「（強積金）」）及其追蹤指數基金；略過「（行業計劃）」及其他東亞計劃
  { id: 'bea', urls: ['https://invest.hket.com/fundmpf/daily/MPF_bea.html'], keep: /（強積金）|\(強積金\)|追蹤指數/ },
];

async function scrapeOtherDaily() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'] });
  const context = await browser.newContext({ userAgent: UA, locale: 'zh-HK', timezoneId: 'Asia/Hong_Kong' });
  const page = await context.newPage();
  const out = [];
  for (const src of DAILY_SOURCES) {
    for (const url of src.urls) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(3000);
        const rows = await page.evaluate(() => {
          const res = [];
          document.querySelectorAll('tr').forEach(tr => {
            const cells = [...tr.querySelectorAll('th,td')].map(c => c.innerText.replace(/\s+/g, ' ').trim());
            if (cells.length < 2) return;
            // 經濟日報部分頁面（例如永明）日期只寫兩位年份「03/12/26」，其他頁面寫「02/12/2026」：兩種都要接受
            const date = cells.find(c => /^\d{1,2}[\/-]\d{1,2}[\/-](\d{2}|\d{4})$/.test(c)) || '';
            const nums = cells.filter(c => /^(HK)?\$?\s*\d{1,5}\.\d+$/.test(c.replace(/,/g, '')));
            const name = cells.find(c => /[一-鿿A-Za-z]{2,}/.test(c) && !/^(HK\$|HKD|港元)$/i.test(c));
            if (name && nums.length) res.push({ name, nums, date });
          });
          return res;
        });
        let n = 0;
        rows.forEach(r => {
          // 兩位年份 → 20xx（日／月／年）
          const date = parseDate(String(r.date).replace(/^(\d{1,2})([\/-])(\d{1,2})\2(\d{2})$/, (m, d, s, mo, y) => `${d}/${mo}/20${y}`));
          const v = num(r.nums[0]);
          if (!date || !(v > 0)) return;
          if (src.keep && !src.keep.test(r.name)) return; // 不屬目標計劃的基金
          out.push({ provider: src.id, date, fund: cleanName(r.name), bid: v.toFixed(4), offer: v.toFixed(4), src: url });
          n++;
        });
        console.log(`  ${n ? '✔' : '⚠'} ${src.id}：${url.split('/').pop()} 讀取 ${n} 行`);
      } catch (e) {
        console.log(`  ⚠ ${src.id} 讀取失敗：${e.message.split('\n')[0]}`);
      }
    }
  }
  await browser.close();
  return out;
}

// ---------- 1c. 基金名稱配對：把每日來源的名稱統一為積金局（MPFA）名稱 ----------
// 解決「同一隻基金在不同來源寫法不同 → 被拆成兩條走勢線」的問題
const ZH_DICT = [
  [/核心累積/g, ' core accumulation '], [/65歲後/g, ' age 65 plus '], [/恒指|恒生指數/g, ' hang seng index '],
  [/國企|中國企業/g, ' china enterprises '], [/北美|美洲/g, ' north america '], [/美國/g, ' united states '],
  [/香港/g, ' hong kong '], [/大中華|中華|中國|中港/g, ' china chinese '], [/亞太/g, ' asia pacific '],
  [/亞洲/g, ' asia asian '], [/亞歐/g, ' eurasia '], [/歐洲/g, ' europe european '], [/日本/g, ' japan '],
  [/環球|全球|國際|世界/g, ' global international world '], [/債券/g, ' bond '], [/保守/g, ' conservative '],
  [/保證|保本/g, ' guaranteed '], [/增長/g, ' growth '], [/平衡|均衡/g, ' balanced '], [/穩定|穩健|平穩/g, ' stable '],
  [/股票/g, ' equity '], [/追蹤/g, ' tracker '], [/指數/g, ' index '], [/人民幣/g, ' rmb '], [/退休/g, ' retirement '],
  [/入息|收益/g, ' income '], [/康健|醫療|健康/g, ' healthcare '], [/科技/g, ' tech '], [/港元/g, ' hkd '],
  [/動力/g, ' dynamic '], [/中證/g, ' csi '], [/行業/g, ' sector '],
];
const STOP = new Set(['fund', 'funds', 'mpf', 'the', 'and', 'of', 'class', 'scheme', 'portfolio', 'manulife', 'aia', 'principal', 'bea', 'bct', 'sun', 'life', 'fidelity', 'boc', 'prudential', 'hsbc', 'haitong', 'supertrust', 'mandatory', 'provident', 'constituent']);
function nameTokens(name) {
  let s = String(name).replace(/\(.*?\)|（.*?）/g, ' ');
  ZH_DICT.forEach(([re, en]) => { s = s.replace(re, en); });
  s = s.toLowerCase().replace(/基金|計劃|強積金/g, ' ').replace(/^[\s-]*hang\s*seng\s+(?!index|china)/, ' ');
  const toks = s.replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(t => t && !STOP.has(t));
  return toks.map(t => ({ american: 'america', european: 'europe', asian: 'asia', chinese: 'china', us: 'united', 'u': 'united' }[t] || t));
}
const clsZh = s => (String(s).match(/[（(]\s*([A-Z0-9]{1,2})\s*類/i) || [])[1]?.toUpperCase() || '';
const clsEn = s => (String(s).match(/\bclass\s*([A-Z0-9]{1,2})\s*$/i) || [])[1]?.toUpperCase() || '';
function similarity(a, b) {
  const A = new Set(nameTokens(a)), B = new Set(nameTokens(b));
  const inter = [...A].filter(x => B.has(x)).length;
  return inter / (new Set([...A, ...B]).size || 1);
}
// history: Map(provider|fund → [{t,v}]) 已排序
function priceNear(hist, t) {
  let best = null;
  for (const p of hist) { if (p.t <= t) best = p; else break; }
  return best || hist[0];
}
function buildHistory(monthlyRows, canonDailyRows) {
  const h = new Map();
  const push = (p, f, d, v) => { if (!(v > 0)) return; const k = p + '|' + f; if (!h.has(k)) h.set(k, []); h.get(k).push({ t: Date.parse(d + 'T00:00:00Z'), v }); };
  monthlyRows.forEach(r => push(r.provider || 'hangseng', r.fund, r.date, +r.price));
  canonDailyRows.forEach(r => push(r.provider || 'hangseng', r.fund, r.date, +r.bid));
  h.forEach(arr => arr.sort((a, b) => a.t - b.t));
  return h;
}
// 為一批 { name, date, v } 找出對應的積金局名稱（同一受託人內，一對一）
function matchNames(provider, items, hist, nameMap) {
  const cands = [...hist.keys()].filter(k => k.startsWith(provider + '|')).map(k => k.slice(provider.length + 1));
  const result = new Map(), log = [];
  const pairs = [];
  for (const it of items) {
    const t = Date.parse(it.date + 'T00:00:00Z');
    for (const c of cands) {
      // 單位類別必須一致：「(A類單位)」只可配「Class A」（之前永明 A／B 類被對調）
      const cs = clsZh(it.name), cc = clsEn(c);
      if (cs && cc && cs !== cc) continue;
      const ref = priceNear(hist.get(provider + '|' + c), t);
      const ratio = it.v / ref.v, gap = Math.abs(t - ref.t) / 86400000;
      const tol = gap <= 10 ? 0.05 : gap <= 40 ? 0.12 : 0.2;
      if (Math.abs(Math.log(ratio)) > tol) continue;
      const sim = similarity(it.name, c);
      const remembered = nameMap[it.name] === c;
      if (!remembered && sim < 0.25 && !(gap <= 10 && Math.abs(ratio - 1) < 0.003)) continue;
      pairs.push({ it, c, score: sim * 2 - Math.abs(Math.log(ratio)) * 6 + (remembered ? 3 : 0), sim, ratio, gap });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedC = new Set();
  for (const p of pairs) {
    if (result.has(p.it.name) || usedC.has(p.c)) continue;
    result.set(p.it.name, p.c); usedC.add(p.c);
    log.push({ provider, source: p.it.name, matched: p.c, sim: +p.sim.toFixed(2), priceRatio: +p.ratio.toFixed(4), gapDays: Math.round(p.gap) });
  }
  items.forEach(it => { if (!result.has(it.name)) log.push({ provider, source: it.name, matched: null, price: it.v, date: it.date }); });
  return { result, log };
}
// 把每日行的 fund 名稱統一為積金局名稱；無法配對的保留原名（若該受託人沒有積金局數據）或剔除
function canonicalizeDaily(rows, monthlyRows) {
  const mapFile = 'data/name_map.json';
  const nameMap = fs.existsSync(mapFile) ? JSON.parse(fs.readFileSync(mapFile, 'utf8')) : {};
  const monthlyNames = new Set(monthlyRows.map(r => (r.provider || 'hangseng') + '|' + r.fund));
  const isCanon = r => monthlyNames.has(r.provider + '|' + r.fund);
  const hist = buildHistory(monthlyRows, rows.filter(isCanon));
  const byProv = new Map();
  rows.filter(r => !isCanon(r)).forEach(r => {
    if (!byProv.has(r.provider)) byProv.set(r.provider, new Map());
    const m = byProv.get(r.provider);
    // 以該名稱最早一行做配對（與積金局歷史重疊最多）
    if (!m.has(r.fund) || r.date < m.get(r.fund).date) m.set(r.fund, { name: r.fund, date: r.date, v: +r.bid });
  });
  const rename = new Map(), fullLog = [];
  byProv.forEach((m, provider) => {
    const hasMonthly = [...hist.keys()].some(k => k.startsWith(provider + '|'));
    if (!hasMonthly) return; // 該受託人未有積金局數據：保留原名
    nameMap[provider] = nameMap[provider] || {};
    const { result, log } = matchNames(provider, [...m.values()], hist, nameMap[provider]);
    result.forEach((c, src) => { rename.set(provider + '|' + src, c); nameMap[provider][src] = c; });
    fullLog.push(...log);
  });
  const out = [];
  let dropped = 0;
  rows.forEach(r => {
    if (isCanon(r)) return out.push(r);
    const c = rename.get(r.provider + '|' + r.fund);
    if (c) return out.push({ ...r, fund: c });
    const hasMonthly = [...hist.keys()].some(k => k.startsWith(r.provider + '|'));
    if (!hasMonthly || r.provider === 'hangseng') return out.push(r); // 恒生原有每日數據不刪除
    dropped++;
  });
  fs.writeFileSync(mapFile, JSON.stringify(nameMap, null, 2) + '\n');
  fs.writeFileSync('debug/daily_name_match.json', JSON.stringify(fullLog, null, 2) + '\n');
  const unmatched = fullLog.filter(x => !x.matched).length;
  console.log(`  名稱配對：統一 ${rename.size} 個名稱，未能配對 ${unmatched} 個（略過 ${dropped} 行，詳見 debug/daily_name_match.json）`);
  // 同一 provider|date|fund 只保留一行（優先保留較新來源）
  const dedup = new Map();
  out.forEach(r => dedup.set(r.provider + '|' + r.date + '|' + r.fund, r));
  return [...dedup.values()];
}

// ---------- 2. 積金局：11大公司每月綜合價格表 ----------
async function fetchBuf(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 2000 || buf.slice(0, 200).toString().toLowerCase().includes('<html')) throw new Error('非 Excel 檔案');
  return buf;
}
function lastDay(y, m) { return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); }

// 積金局每月價格表的實際版面（每行 5 欄）：[核准受託人, 註冊計劃名稱, 成分基金名稱, 單位價格, 備註]
// ・計劃名稱只出現在該計劃的第一行（英文），下一行是中文名稱
// ・每隻基金佔兩行：英文行有價格，中文行沒有價格
// 因此必須以「計劃名稱欄」決定基金屬於哪個計劃；不屬於 11 個目標計劃的基金一律略過。
// （舊版以第一欄判斷，結果同一受託人旗下其他計劃的基金會被誤算入上一個目標計劃，例如 BCT 積金之選變成 149 隻）
const hasCjk = s => /[㐀-鿿]/.test(s);
const normScheme = s => String(s ?? '').replace(/[‐-―−]/g, '-').replace(/\s+/g, ' ').trim();
function parseMpfaRows(rows, fallbackDate) {
  let date = '', cS = 1, cF = 2, cP = 3, headRow = -1;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const r = (rows[i] || []).map(c => String(c ?? ''));
    if (!date) {
      const m = r.join(' ').match(/as\s*at\s*(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})/i); // 例：as at 30.10.2026
      if (m) date = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    const s = r.findIndex(c => /name\s*of\s*registered\s*scheme/i.test(c));
    if (s >= 0 && headRow < 0) {
      headRow = i; cS = s;
      const f = r.findIndex(c => /name\s*of\s*constituent\s*fund/i.test(c)), p = r.findIndex(c => /unit\s*price/i.test(c));
      if (f >= 0) cF = f;
      if (p >= 0) cP = p;
    }
  }
  if (!date) for (const r of rows.slice(0, 15)) { const d = parseDate((r || []).join(' ')); if (d) { date = d; break; } }

  const out = [];
  let provider = null;
  for (let i = headRow + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const sRaw = normScheme(r[cS]);
    if (sRaw) {
      // 中文名稱行略過；若同一格內「英文＋中文」並列，取中文之前的英文部分
      const en = hasCjk(sRaw) ? normScheme(sRaw.split(/[　-鿿＀-￯]/)[0]) : sRaw;
      if (en.length >= 12 || (!hasCjk(sRaw) && /[a-z]{3}/i.test(en))) {
        const t = TARGET_SCHEMES.find(x => x.re.test(en));
        provider = t ? t.id : null; // 進入另一個計劃：非目標計劃即停止收錄
      }
    }
    if (!provider) continue;
    const fund = cleanName(r[cF]);
    const pv = r[cP];
    const price = typeof pv === 'number' ? pv : /^\s*\d[\d,]*(\.\d+)?\s*$/.test(String(pv ?? '')) ? +String(pv).replace(/,/g, '') : NaN;
    if (!fund || hasCjk(fund) && !/[a-z]{3}/i.test(fund) && !(price > 0)) continue;
    if (!(price > 0) || price >= 100000) continue; // 沒有價格（例如 "--"）的行不收錄
    // 下一行是同一基金的官方中文名稱（沒有價格）
    const nx = rows[i + 1] || [], zhRaw = cleanName(nx[cF]);
    const zh = zhRaw && hasCjk(zhRaw) && !(typeof nx[cP] === 'number') ? zhRaw : '';
    out.push({ provider, date: date || fallbackDate, fund, price: price.toFixed(4), zh });
  }
  const map = new Map();
  out.forEach(r => map.set(r.provider + '|' + r.fund, r));
  return [...map.values()];
}
function parseMpfaXls(buf, fallbackDate) {
  const XLSX = globalThis.__XLSX;
  const wb = XLSX.read(buf, { type: 'buffer' });
  const out = [];
  for (const sn of wb.SheetNames) {
    // raw: true → 價格欄直接取數值（避免 247.8 這類只有一位小數的價格因格式化而被漏掉）
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: '' });
    if (rows.length) out.push(...parseMpfaRows(rows, fallbackDate));
  }
  return out;
}

async function monthlyUpdate() {
  try { globalThis.__XLSX = (await import('xlsx')).default; } catch (e) { return []; }
  const urls = new Map();
  try {
    const html = await (await fetch(MPFA_LIST, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) })).text();
    for (const m of html.matchAll(/href="([^"]*consolidated_list_for_([a-z]{3})_(\d{2})[^"]*\.xlsx?)"/gi)) {
      const u = new URL(m[1].replace(/&amp;/g, '&'), MPFA_LIST).href;
      urls.set(u, lastDay(2000 + +m[3], MON[m[2].toLowerCase()]));
    }
  } catch (e) {}

  if (backfill) {
    const now = new Date();
    for (let k = 1; k <= 120; k++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
      const u = MPFA_FILE(MONTHS[d.getUTCMonth()], String(d.getUTCFullYear()).slice(2));
      if (![...urls.keys()].some(x => x.toLowerCase() === u.toLowerCase())) urls.set(u, lastDay(d.getUTCFullYear(), d.getUTCMonth() + 1));
    }
  }

  const existingRows = readCsv('data/monthly.csv');
  const hasHaitong = existingRows.some(r => r.provider === 'haitong');
  const needNames = !fs.existsSync('data/fund_names.json'); // 未有官方中文名稱檔 → 重新讀取最新一個月
  const monthCounts = new Map();
  existingRows.forEach(r => { const m = String(r.date).slice(0, 7); monthCounts.set(m, (monthCounts.get(m) || 0) + 1); }); // 以月份計（價格日期未必是月底最後一日）

  const out = [];
  let miss = 0, idx = 0;
  for (const [u, d] of [...urls].sort((a, b) => a[1] < b[1] ? 1 : -1)) {
    idx++;
    const needAutoMulti = !hasHaitong && idx <= 48;
    if ((monthCounts.get(d.slice(0, 7)) || 0) >= 120 && !backfill && !needAutoMulti && !(needNames && idx === 1)) continue;
    try {
      const rows = parseMpfaXls(await fetchBuf(u), d);
      if (!rows.length) continue;
      out.push(...rows); miss = 0;
      console.log(`  ✔ 積金局 ${d}：取得 ${rows.length} 隻基金（涵蓋 11 大受託人）`);
    } catch (e) {
      if (++miss >= 6 && backfill) break;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  return out;
}

// ---------- 3. 進階量化引擎：10月均線 ＋ 斜率 ＋ 動能加速度 ＋ 1年高點回撤 ----------
const keyOf = (provider, name) => `${provider}_${String(name).toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '')}`;
const DAY = 86400000;
const toT = d => Date.parse(d + 'T00:00:00Z');
const isEquity = name => /equity|index|north america|europe|asia|chinese|china|hang seng|healthcare|tech|japan|pacific|us |u\.s\.|global|korea|taiwan/i.test(name)
  && !/bond|conservative|guaranteed|balanced|stable|growth|age 65|core|retirement|money market|interest|capital preservation/i.test(name);

function calcSmaAt(pts, targetT) {
  const vals = [];
  for (let m = 0; m < 10; m++) {
    const cut = targetT - m * 30.4375 * DAY;
    let best = null;
    for (const p of pts) { if (p.t <= cut) best = p; else break; }
    if (best) vals.push(best.v);
  }
  if (vals.length < 8) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

// ===== 技術指標引擎（前端 index.html 與後端 update.mjs 共用同一套計法） =====
// 每日數據足夠（≥210 個每日價）→ 雙均線用 50日/200日、其他指標用週線；否則用月線（3月/10月線、14個月 RSI 等）
const TECH_DAY = 86400000;
function techResample(pts, frame) {
  const out = [];
  for (const p of pts) {
    const d = new Date(p.t);
    const key = frame === 'M' ? d.getUTCFullYear() * 12 + d.getUTCMonth() : Math.floor((p.t / TECH_DAY + 3) / 7);
    const last = out[out.length - 1];
    if (last && last.k === key) { last.v = p.v; last.t = p.t; } else out.push({ k: key, t: p.t, v: p.v });
  }
  return out;
}
function techSma(vals, n, i) { if (i + 1 < n || i < 0) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += vals[k]; return s / n; }
function techEma(vals, n) { const a = 2 / (n + 1); let e = null; return vals.map(v => (e = e == null ? v : v * a + e * (1 - a))); }
function techRsi(vals, n = 14) {
  if (vals.length < n + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = vals[i] - vals[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < vals.length; i++) { const d = vals[i] - vals[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function techIndicators(pts) {
  if (!pts || pts.length < 12) return null;
  const daily = pts.filter(p => p.daily);
  const useDaily = daily.length >= 210;
  const frame = useDaily ? 'W' : 'M';
  const series = techResample(useDaily ? daily : pts, frame);
  const vals = series.map(s => s.v), n = vals.length, L = n - 1;
  const res = { frame, periods: n, cross: null, rsi: null, macd: null, boll: null };

  // 1. 雙均線交叉
  {
    let cv, fastN, slowN, back, label;
    if (useDaily) { cv = daily.map(p => p.v); fastN = 50; slowN = 200; back = 15; label = '50日 / 200日線'; }
    else { cv = techResample(pts, 'M').map(s => s.v); fastN = 3; slowN = 10; back = 3; label = '3個月 / 10個月線'; }
    const i = cv.length - 1;
    const f = techSma(cv, fastN, i), s = techSma(cv, slowN, i);
    if (f && s) {
      const r = f / s - 1;
      const fp = techSma(cv, fastN, i - back), sp = techSma(cv, slowN, i - back);
      const rp = fp && sp ? fp / sp - 1 : null;
      const state = Math.abs(r) < 0.005 ? 'NEUTRAL' : r > 0 ? 'GOLDEN_CROSS' : 'DEATH_CROSS';
      res.cross = { state, label, gap: r, recent: rp != null && Math.sign(rp) !== Math.sign(r) && Math.abs(r) >= 0.005 };
    }
  }
  // 2. RSI(14)
  const rsi = techRsi(vals, 14);
  if (rsi != null) res.rsi = { value: rsi, state: rsi > 70 ? 'OVERBOUGHT' : rsi < 30 ? 'OVERSOLD' : 'NORMAL' };
  // 3. MACD(12,26,9) 與背馳
  if (n >= 35) {
    const e12 = techEma(vals, 12), e26 = techEma(vals, 26);
    const macd = vals.map((_, i) => e12[i] - e26[i]);
    const sig = techEma(macd, 9);
    const hist = macd.map((m, i) => m - sig[i]);
    const rec = [L - 2, L - 1, L], pri = []; for (let i = L - 11; i <= L - 3; i++) pri.push(i);
    const mn = (a, idx) => Math.min(...idx.map(i => a[i])), mx = (a, idx) => Math.max(...idx.map(i => a[i]));
    let div = 'NONE';
    if (mn(vals, rec) < mn(vals, pri) && mn(hist, rec) > mn(hist, pri) && hist[L] > hist[L - 1]) div = 'BULL_DIV';
    else if (mx(vals, rec) > mx(vals, pri) && mx(hist, rec) < mx(hist, pri) && hist[L] < hist[L - 1]) div = 'BEAR_DIV';
    res.macd = { hist: hist[L], dir: hist[L] >= hist[L - 1] ? 'UP' : 'DOWN', above: hist[L] >= 0, div };
  }
  // 4. 布林通道(20, ±2SD)：%B 與收窄
  if (n >= 20) {
    const bandAt = i => {
      const m = techSma(vals, 20, i); if (m == null) return null;
      let v = 0; for (let k = i - 19; k <= i; k++) v += (vals[k] - m) ** 2;
      const sd = Math.sqrt(v / 20);
      return { m, up: m + 2 * sd, lo: m - 2 * sd, w: m ? 4 * sd / m : 0 };
    };
    const b = bandAt(L);
    const widths = []; for (let i = Math.max(19, L - 35); i <= L; i++) { const x = bandAt(i); if (x) widths.push(x.w); }
    const sorted = [...widths].sort((a, c) => a - c);
    const p20 = sorted[Math.floor(sorted.length * 0.2)];
    const pctB = b.up > b.lo ? (vals[L] - b.lo) / (b.up - b.lo) : 0.5;
    res.boll = { pctB, width: b.w, squeeze: widths.length >= 12 && b.w <= p20, state: pctB > 1 ? 'UPPER' : pctB < 0 ? 'LOWER' : 'MID' };
  }
  return res;
}

// ---------- 3b. 影子 ETF 配對（月度對數回報 Pearson 相關，r ≥ 0.90）與成交量倍數 ----------
function loadBenchSeries() {
  const m = new Map();
  readCsv('data/benchmarks.csv').forEach(r => {
    const c = +r.close; if (!(c > 0)) return;
    if (!m.has(r.symbol)) m.set(r.symbol, { symbol: r.symbol, name: r.name || r.symbol, pts: [] });
    const b = m.get(r.symbol); if (r.name && b.name === b.symbol) b.name = r.name;
    b.pts.push({ t: toT(r.date), c, v: +r.volume || 0, days: +r.days || 1 });
  });
  m.forEach(b => b.pts.sort((a, c) => a.t - c.t));
  return m;
}
function shadowMatch(pts, benches) {
  const at = (arr, t, key) => { let lo = 0, hi = arr.length - 1, a = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (arr[mid].t <= t) { a = mid; lo = mid + 1; } else hi = mid - 1; } return a >= 0 ? arr[a] : null; };
  const tEnd = pts[pts.length - 1].t, fs = [];
  for (let k = 0; k <= 36; k++) { const p = at(pts, tEnd - k * 30.4375 * DAY); if (!p) break; if (fs.length && fs[fs.length - 1] === p) continue; fs.push(p); }
  fs.reverse();
  let best = null;
  benches.forEach(b => {
    const pairs = [];
    fs.forEach(p => { const e = at(b.pts, p.t); if (e && p.t - e.t <= 7 * DAY) pairs.push([p.v, e.c]); });
    const xs = [], ys = [];
    for (let i = 1; i < pairs.length; i++) { xs.push(Math.log(pairs[i][0] / pairs[i - 1][0])); ys.push(Math.log(pairs[i][1] / pairs[i - 1][1])); }
    if (xs.length < 24) return;
    const mx = xs.reduce((a, c) => a + c, 0) / xs.length, my = ys.reduce((a, c) => a + c, 0) / ys.length;
    let sxy = 0, sxx = 0, syy = 0; xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) ** 2; syy += (ys[i] - my) ** 2; });
    if (!sxx || !syy) return;
    const r = sxy / Math.sqrt(sxx * syy);
    if (!best || r > best.r) best = { b, r, n: xs.length };
  });
  if (!best) return null;
  const d = best.b.pts.filter(p => p.days === 1).slice(-20);
  const ma20 = d.length === 20 ? d.reduce((a, c) => a + c.v, 0) / 20 : null;
  const v5 = d.length === 20 ? d.slice(-5).reduce((a, c) => a + c.v, 0) / 5 : null;
  return { symbol: best.b.symbol, name: best.b.name, corr: +best.r.toFixed(4), months: best.n, matched: best.r >= 0.9, etfVolRatio: ma20 ? +(v5 / ma20).toFixed(2) : null };
}

// ---------- 3c. 宏觀情境：以市場數據自動判斷（可在 JSON 內手動覆蓋個別因子） ----------
// data/macro_outlook.json：
//   mode: "auto"（預設，每次運行自動更新）或 "manual"（完全手動，腳本不會改動）
//   override: { "chinaPolicy": "strong_stim" } → 只覆蓋指定因子，其餘照樣自動判斷
const MACRO_OPTIONS = {
  rateCycle: 'cutting（減息週期）/ high_hold（高息維持）/ hiking（重啟加息風險）',
  geopolitics: 'calm（平穩）/ elevated（局部摩擦、關稅）/ high_tension（戰事與能源衝擊）',
  aiCapexCycle: 'boom（算力擴張）/ consolidation（高位消化估值）/ slowdown（資本開支放緩）',
  chinaPolicy: 'strong_stim（強力刺激）/ targeted_stim（溫和托底）/ weak（觀望）'
};
const MACRO_VALID = {
  rateCycle: ['cutting', 'high_hold', 'hiking'], geopolitics: ['calm', 'elevated', 'high_tension'],
  aiCapexCycle: ['boom', 'consolidation', 'slowdown'], chinaPolicy: ['strong_stim', 'targeted_stim', 'weak']
};
const MACRO_DEFAULTS = { rateCycle: 'high_hold', geopolitics: 'elevated', aiCapexCycle: 'consolidation', chinaPolicy: 'targeted_stim' };
// 純函數：由各市場序列（[{date, close}] 由舊至新）推斷四大宏觀因子；缺數據的因子回傳 null
function inferMacro(S) {
  const last = a => a?.[a.length - 1]?.close;
  const back = (a, n) => a && a.length > n ? a[a.length - 1 - n].close : null;
  const ret = (a, n) => { const b = back(a, n); return b ? last(a) / b - 1 : null; };
  const sma = (a, n) => a && a.length >= n ? a.slice(-n).reduce((s, x) => s + x.close, 0) / n : null;
  const avg = (a, n) => a && a.length >= n ? a.slice(-n).reduce((s, x) => s + x.close, 0) / n : null;
  const pct = v => (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
  const pp = v => (v >= 0 ? '+' : '') + v.toFixed(2) + ' 個百分點';
  const out = {}, ev = {};
  // 1. 利率：13 週美國國庫券息率（^IRX，單位 %）
  {
    const a = S['^IRX'];
    if (a && a.length > 130) {
      const now = last(a), d3 = now - back(a, 63), d6 = now - back(a, 126);
      out.rateCycle = (d6 <= -0.5 || d3 <= -0.3) ? 'cutting' : d3 >= 0.3 ? 'hiking' : now >= 3 ? 'high_hold' : 'cutting';
      const tnx = last(S['^TNX']);
      ev.rateCycle = `13週美國國庫券息率 ${now.toFixed(2)}%（3個月 ${pp(d3)}、6個月 ${pp(d6)}）${tnx ? `；10年期美債息率 ${tnx.toFixed(2)}%` : ''}。規則：6個月跌 ≥0.5 或 3個月跌 ≥0.3 → 減息週期；3個月升 ≥0.3 → 加息風險；其餘息率 ≥3% → 高息維持。`;
    }
  }
  // 2. 地緣政治：VIX 20日平均 ＋ 布蘭特期油 3個月升幅
  {
    const vix = avg(S['^VIX'], 20), oil = ret(S['BZ=F'], 63);
    if (vix != null || oil != null) {
      const v = vix ?? 0, o = oil ?? 0;
      out.geopolitics = (v >= 28 || o >= 0.25) ? 'high_tension' : (v >= 18 || o >= 0.10) ? 'elevated' : 'calm';
      ev.geopolitics = `VIX 恐慌指數 20日平均 ${vix != null ? vix.toFixed(1) : '—'}；布蘭特期油 3個月 ${oil != null ? pct(oil) : '—'}。規則：VIX ≥28 或油價 3個月升 ≥25% → 戰事與能源衝擊；VIX ≥18 或油價升 ≥10% → 局部摩擦；其餘 → 平穩。`;
    }
  }
  // 3. AI 週期：半導體 ETF（SMH）相對標普500 ＋ 200日線
  {
    const smh = S['SMH'], spy = S['SPY'];
    const m200 = sma(smh, 200), r6 = ret(smh, 126), s6 = ret(spy, 126);
    if (m200 && r6 != null && s6 != null) {
      const above = last(smh) > m200, rel = r6 - s6;
      out.aiCapexCycle = above && rel >= 0.05 ? 'boom' : !above && rel <= -0.05 ? 'slowdown' : 'consolidation';
      ev.aiCapexCycle = `半導體 ETF（SMH）${above ? '高於' : '低於'} 200日線 ${pct(last(smh) / m200 - 1)}；近6個月 ${pct(r6)}，相對標普500 ${pct(rel)}。規則：高於200日線且跑贏 ≥5% → 算力擴張；低於200日線且跑輸 ≥5% → 資本開支放緩；其餘 → 高位消化估值。`;
    }
  }
  // 4. 內地政策（市場反映）：滬深300 ETF（3188.HK）＋ 國企指數 ETF（2828.HK）
  {
    const xs = ['3188.HK', '2828.HK'].map(k => S[k]).filter(a => a && a.length > 200);
    if (xs.length) {
      const r3 = xs.reduce((s, a) => s + ret(a, 63), 0) / xs.length;
      const below = xs.every(a => last(a) < sma(a, 200));
      out.chinaPolicy = r3 >= 0.15 ? 'strong_stim' : (r3 <= -0.08 && below) ? 'weak' : 'targeted_stim';
      ev.chinaPolicy = `滬深300 及國企指數 ETF 近3個月平均 ${pct(r3)}，${below ? '均低於' : '未全部低於'} 200日線（以市場走勢推斷政策力度，並非直接追蹤政策公告）。規則：3個月升 ≥15% → 強力刺激；跌 ≥8% 且低於200日線 → 觀望；其餘 → 溫和托底。`;
    }
  }
  return { values: out, evidence: ev };
}
async function updateMacroOutlook() {
  const file = 'data/macro_outlook.json';
  let cur = {};
  try { if (fs.existsSync(file)) cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.log('  ⚠ macro_outlook.json 格式有誤，將重新建立'); }
  const mode = cur.mode === 'manual' ? 'manual' : 'auto';
  const override = cur.override && typeof cur.override === 'object' ? cur.override : {};
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const next = { updated: cur.updated || today, mode, ...MACRO_DEFAULTS };
  Object.keys(MACRO_VALID).forEach(k => { if (MACRO_VALID[k].includes(cur[k])) next[k] = cur[k]; });
  const sources = { ...(cur.sources || {}) }, evidence = { ...(cur.evidence || {}) };
  if (mode === 'auto') {
    const S = {};
    for (const sym of ['^IRX', '^TNX', '^VIX', 'BZ=F', 'SMH', 'SPY', '3188.HK', '2828.HK']) {
      try { S[sym] = (await fetchYahoo(sym, '2y')).sort((a, b) => a.date < b.date ? -1 : 1); }
      catch (e) { console.log(`  ⚠ 宏觀指標 ${sym} 抓取失敗：${e.message}`); }
      await new Promise(r => setTimeout(r, 300));
    }
    const { values, evidence: ev } = inferMacro(S);
    Object.keys(MACRO_VALID).forEach(k => {
      if (values[k]) { next[k] = values[k]; sources[k] = 'auto'; evidence[k] = ev[k]; }
      else { sources[k] = 'previous'; evidence[k] = '（數據暫缺，沿用上次）' + String(evidence[k] || '').replace(/^（數據暫缺，沿用上次）/, ''); }
    });
    next.updated = today;
  }
  Object.entries(override).forEach(([k, v]) => { if (MACRO_VALID[k]?.includes(v)) { next[k] = v; sources[k] = 'manual'; } });
  if (mode === 'manual') Object.keys(MACRO_VALID).forEach(k => { if (!override[k]) sources[k] = 'manual'; });
  const outObj = { ...next, override, sources, evidence, _options: MACRO_OPTIONS,
    _說明: 'mode 設為 "auto" 會每次運行自動以市場數據判斷；設為 "manual" 則完全手動。override 可只覆蓋個別因子，例如 {"chinaPolicy": "strong_stim"}。' };
  fs.writeFileSync(file, JSON.stringify(outObj, null, 2) + '\n');
  console.log(`  ✔ 宏觀情境（${mode === 'auto' ? '自動' : '手動'}）：利率 ${next.rateCycle}｜地緣 ${next.geopolitics}｜AI ${next.aiCapexCycle}｜內地 ${next.chinaPolicy}${Object.keys(override).length ? `（手動覆蓋：${Object.keys(override).join(', ')}）` : ''}`);
}

function runAnalysis(dailyRows, monthlyRows) {
  const map = new Map();
  const add = (provider, name, d, v, isDaily) => {
    if (!d || !(v > 0)) return;
    const p = provider || 'hangseng';
    const k = keyOf(p, name);
    if (!map.has(k)) map.set(k, { key: k, provider: p, name, pts: new Map() });
    const f = map.get(k);
    if (isDaily) f.name = name;
    if (isDaily || !f.pts.has(d)) f.pts.set(d, { d, t: toT(d), v, daily: isDaily });
  };
  monthlyRows.forEach(r => add(r.provider, r.fund, r.date, +r.price, false));
  dailyRows.forEach(r => add(r.provider, r.fund, r.date, +r.bid, true));

  const results = [];
  for (const f of map.values()) {
    const pts = [...f.pts.values()].sort((a, b) => a.t - b.t);
    if (pts.length < 8) continue;
    const last = pts[pts.length - 1];

    const smaNow = calcSmaAt(pts, last.t);
    const sma1mAgo = calcSmaAt(pts, last.t - 31 * DAY);
    if (!smaNow) continue;

    const dev = last.v / smaNow - 1;
    const smaSlope = sma1mAgo ? (smaNow / sma1mAgo - 1) : 0;

    const getRet = days => {
      let base = null;
      for (const p of pts) { if (p.t <= last.t - days * DAY) base = p; else break; }
      return base ? (last.v / base.v - 1) : null;
    };
    const mom3 = getRet(91);
    const mom6 = getRet(182);

    // 計算距離過去 1 年最高點的回撤幅度
    const pts1y = pts.filter(p => p.t >= last.t - 365 * DAY);
    const high1y = pts1y.length ? Math.max(...pts1y.map(p => p.v)) : last.v;
    const ddFromHigh = last.v / high1y - 1;

    // 判斷綜合狀態（結合轉強 / 轉差先行預警）
    let state = 'WARN';
    if (dev <= -0.02) {
      state = 'BEAR'; // 長線跌浪
    } else if (dev >= 0.02 && (ddFromHigh <= -0.06 || (mom3 !== null && mom3 < -0.02))) {
      state = 'FADING'; // 高位回撤超6%或近一季轉負 -> 動能轉差預警
    } else if (mom3 !== null && mom6 !== null && (mom3 * 2 > mom6) && smaSlope > 0 && dev > -0.01) {
      state = 'RISING'; // 3月動能加速超越6月且均線向上 -> 加速轉強
    } else if (dev >= 0.02) {
      state = 'BULL'; // 穩步強勢
    }

    // 綜合強勢評分（用於 Top 5 排行榜）
    const score = (mom6 ?? 0) * 0.5 + (mom3 ?? 0) * 0.3 + dev * 0.2;

    results.push({
      key: f.key,
      provider: f.provider,
      name: f.name,
      date: last.d,
      price: last.v,
      sma10m: +smaNow.toFixed(4),
      dev: +(dev * 100).toFixed(2),
      mom3: mom3 != null ? +(mom3 * 100).toFixed(2) : null,
      mom6: mom6 != null ? +(mom6 * 100).toFixed(2) : null,
      dd: +(ddFromHigh * 100).toFixed(2),
      score: +(score * 100).toFixed(2),
      state,
      isEquity: isEquity(f.name),
      tech: techIndicators(pts),
      etf: BENCH_SERIES.size && !/conservative|guaranteed/i.test(f.name) ? shadowMatch(pts, BENCH_SERIES) : null
    });
  }
  return results;
}

async function sendTelegram(text) {
  const token = process.env.TG_BOT_TOKEN;
  const chatId = process.env.TG_CHAT_ID;
  if (!token || !chatId) return;
  // 已啟用個人化提醒（radar.mjs，設有 SUBS_KEY）時，不再發出舊版「轉勢預警」，避免與每月強弱名單互相矛盾
  if (process.env.SUBS_KEY && process.env.FORCE_NOTIFY !== 'true') return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
    });
    if (res.ok) console.log('  ✔ 已發送 Telegram 提醒');
  } catch (e) {}
}

// ---------- 4. 公開市場影子標的（ETF）真實日線 OHLC 與成交量（Yahoo Finance 公開圖表 API） ----------
// data/benchmarks.csv 欄位：symbol, name, group, date, open, high, low, close, volume, days
// 前端以 open / high / low / close 為高相關 ETF 繪製真實的日 K / 週 K / 月 K 陰陽燭圖
// [代號, 名稱, 類別]：涵蓋強積金主要投資地區、行業、債券及股債混合比例
const BENCH_POOL = [
  // 港股 / 中國
  ['2800.HK', '盈富基金', '港股'], ['2833.HK', '恒生指數ETF', '港股'], ['EWH', 'iShares MSCI香港', '港股'],
  ['2828.HK', '恒生中國企業ETF', '中國'], ['3033.HK', '南方東英恒生科技', '中國'], ['3067.HK', 'iShares恒生科技', '中國'],
  ['2801.HK', 'iShares核心MSCI中國', '中國'], ['FXI', 'iShares中國大型股', '中國'], ['MCHI', 'iShares MSCI中國', '中國'],
  ['3188.HK', '華夏滬深300', '中國'], ['2823.HK', 'iShares富時A50', '中國'],
  // 美國
  ['SPY', '標普500 ETF', '美股'], ['VTI', '美國全市場 ETF', '美股'], ['QQQ', '納斯達克100 ETF', '美股'],
  // 環球
  ['VT', '全世界股票 ETF', '環球'], ['ACWI', 'MSCI全球 ETF', '環球'], ['URTH', 'MSCI世界(已發展) ETF', '環球'],
  ['EFA', 'MSCI歐澳遠東 ETF', '環球'], ['EEM', 'MSCI新興市場 ETF', '環球'], ['VWO', '新興市場 ETF', '環球'],
  // 歐洲
  ['VGK', '富時歐洲 ETF', '歐洲'], ['EZU', 'MSCI歐元區 ETF', '歐洲'],
  // 亞太 / 日韓台
  ['AAXJ', 'MSCI亞洲(日本除外) ETF', '亞太'], ['3010.HK', 'iShares核心MSCI亞洲除日本', '亞太'], ['AIA', 'iShares亞洲50', '亞太'],
  ['EPP', 'MSCI太平洋(日本除外) ETF', '亞太'], ['VPL', '太平洋 ETF', '亞太'],
  ['EWJ', 'MSCI日本 ETF', '日本'], ['DXJ', '日本(對沖匯率) ETF', '日本'], ['EWY', 'MSCI韓國 ETF', '韓台'], ['EWT', 'MSCI台灣 ETF', '韓台'],
  // 行業
  ['XLV', '醫療保健 ETF', '行業'], ['IXJ', '環球醫療保健 ETF', '行業'], ['XLK', '科技行業 ETF', '行業'],
  // 債券
  ['AGG', '美國綜合債券 ETF', '債券'], ['BND', '美國總體債券 ETF', '債券'], ['BNDX', '國際債券(對沖) ETF', '債券'],
  ['BWX', '國際國債 ETF', '債券'], ['IGOV', '國際國債(已發展) ETF', '債券'], ['LQD', '投資級公司債 ETF', '債券'],
  ['EMB', '新興市場美元債 ETF', '債券'], ['TLT', '20年以上美國國債 ETF', '債券'], ['2819.HK', 'ABF香港創富債券', '債券'],
  // 股債混合（對應核心累積、增長、平衡、穩定等混合資產基金）
  ['AOA', '進取配置 80/20 ETF', '股債混合'], ['AOR', '增長配置 60/40 ETF', '股債混合'],
  ['AOM', '溫和配置 40/60 ETF', '股債混合'], ['AOK', '保守配置 30/70 ETF', '股債混合'],
];
async function fetchYahoo(symbol, range = '5y') {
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
      const off = r.meta?.gmtoffset ?? 0;
      const rows = [];
      r.timestamp.forEach((ts, i) => {
        const c = q.close?.[i];
        if (!(c > 0)) return;
        // 真實日線開高低收：個別交易日若缺開／高／低，以收市價補上；並確保 high ≥ max(open, close)、low ≤ min(open, close)
        const o = q.open?.[i] > 0 ? q.open[i] : c;
        const h = Math.max(o, c, q.high?.[i] > 0 ? q.high[i] : 0);
        const l = Math.min(o, c, q.low?.[i] > 0 ? q.low[i] : Infinity);
        rows.push({
          date: new Date((ts + off) * 1000).toISOString().slice(0, 10),
          open: +o.toFixed(4), high: +h.toFixed(4), low: +l.toFixed(4), close: +c.toFixed(4),
          volume: Math.round(q.volume?.[i] || 0)
        });
      });
      return rows;
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
// 近 420 日保留每日 OHLC；更早的壓縮為每週（開＝週內首日開市、高／低＝週內最高／最低、收＝週內最後收市、成交量合計、days＝交易日數），控制檔案大小
function compressBench(rows) {
  // 保留最近約兩年的每日數據（之前為 420 日）：ETF 走勢圖的 200 天線需要較長的每日歷史
  const cut = new Date(Date.now() - 730 * 86400000).toISOString().slice(0, 10);
  const out = [];
  let wk = null;
  for (const r of rows) {
    if (r.date >= cut) { if (wk) { out.push(wk); wk = null; } out.push({ ...r, days: 1 }); continue; }
    const t = Date.parse(r.date + 'T00:00:00Z'), dow = (new Date(t).getUTCDay() + 6) % 7;
    // 週分段同時按月切開，確保每月最後一個交易日都有獨立收市價（月度相關性計算更準確）
    const key = new Date(t - dow * 86400000).toISOString().slice(0, 10) + '|' + r.date.slice(0, 7);
    if (wk && wk.key === key) {
      wk.date = r.date; wk.close = r.close; wk.volume += r.volume; wk.days++;
      wk.high = Math.max(wk.high, r.high ?? r.close); wk.low = Math.min(wk.low, r.low ?? r.close);
    } else {
      if (wk) out.push(wk);
      wk = { key, date: r.date, open: r.open ?? r.close, high: r.high ?? r.close, low: r.low ?? r.close, close: r.close, volume: r.volume, days: 1 };
    }
  }
  if (wk) out.push(wk);
  return out.map(({ key, ...r }) => r);
}
async function updateBenchmarks() {
  const file = 'data/benchmarks.csv';
  const old = readCsv(file);
  const keep = new Map(); // symbol → rows（抓取失敗時保留舊數據）
  old.forEach(r => { if (!keep.has(r.symbol)) keep.set(r.symbol, []); keep.get(r.symbol).push(r); });
  let ok = 0;
  const failed = [], excluded = [];
  for (const [symbol, name, group] of BENCH_POOL) {
    try {
      const rows = (await fetchYahoo(symbol)).sort((a, b) => a.date < b.date ? -1 : 1);
      // 數據檢查：ETF 單日升跌超過 35% 視為來源數據錯誤（例如未調整的拆股），整隻剔除，
      // 讓相似度配對自動改用下一隻最相似的 ETF（3010.HK 曾出現這類錯誤）
      const bad = rows.find((r, i) => i && Math.abs(r.close / rows[i - 1].close - 1) > 0.35);
      if (bad) { keep.delete(symbol); excluded.push({ symbol, name, date: bad.date }); console.log(`  ⚠ ${symbol} ${name}：${bad.date} 價格異常，已剔除`); continue; }
      keep.set(symbol, compressBench(rows).map(r => ({ symbol, name, group, ...r })));
      ok++;
      console.log(`  ✔ ${symbol} ${name}：${rows.length} 個交易日`);
    } catch (e) {
      failed.push(symbol);
      console.log(`  ⚠ ${symbol} 抓取失敗（保留舊數據）：${e.message}`);
    }
    await new Promise(r => setTimeout(r, 400));
  }
  fs.writeFileSync('data/bench_excluded.json', JSON.stringify({ updated: new Date().toISOString(), excluded }, null, 1) + '\n');
  if (!ok && !old.length) return;
  const valid = new Set(BENCH_POOL.map(b => b[0]));
  const meta = new Map(BENCH_POOL.map(([sym, name, group]) => [sym, { name, group }]));
  // 名稱及類別只寫在每隻標的第一行，其餘留空以縮小檔案（前端會自動沿用）
  const all = [...keep.entries()].filter(([sym]) => valid.has(sym)).flatMap(([sym, rows]) =>
    rows.sort((a, b) => a.date < b.date ? -1 : 1).map((r, i) => ({ ...r, name: i ? '' : meta.get(sym).name, group: i ? '' : meta.get(sym).group, days: r.days || 1 })))
    .sort((a, b) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.date < b.date ? -1 : 1);
  // 抓取失敗而沿用的舊行若未有 open / high / low，欄位會留空，前端會自動以前收市作開市補上
  writeCsv(file, ['symbol', 'name', 'group', 'date', 'open', 'high', 'low', 'close', 'volume', 'days'], all);
  const withOhlc = all.filter(r => +r.open > 0 && +r.high > 0 && +r.low > 0).length;
  console.log(`  影子標的數據：成功更新 ${ok}/${BENCH_POOL.length} 隻，共 ${all.length} 行（其中 ${withOhlc} 行有真實 OHLC）${failed.length ? '；失敗：' + failed.join(', ') : ''}`);
}

// ---------- 主程式 ----------
// 先更新積金局每月數據（作為名稱配對的基準），再處理每日價格
console.log('▶ 1. 檢查積金局 11 大受託人每月價格表');
const monthly = await monthlyUpdate();
if (monthly.length) {
  // 官方中文基金名稱（供前端顯示及分類）：data/fund_names.json → { 受託人id: { 英文名: 中文名 } }，以最新月份為準
  {
    const nf = 'data/fund_names.json';
    let names = {};
    try { if (fs.existsSync(nf)) names = JSON.parse(fs.readFileSync(nf, 'utf8')); } catch (e) {}
    [...monthly].sort((a, b) => a.date < b.date ? -1 : 1).forEach(r => { if (r.zh) (names[r.provider] = names[r.provider] || {})[r.fund] = r.zh; });
    fs.writeFileSync(nf, JSON.stringify(names, null, 1) + '\n');
  }
  // 重新解析過的月份整個月取代舊資料（清走舊版誤歸類的行）
  const fresh = new Set(monthly.map(r => r.date.slice(0, 7)));
  const freshMonths = fresh.size;
  let rows = readCsv('data/monthly.csv').filter(r => !fresh.has(String(r.date).slice(0, 7)));
  if (rebuildMonthly) {
    if (freshMonths >= 12) {
      // 首次以新版解析器運行：舊資料有「同名基金被其他計劃價格覆蓋」的問題，寧缺勿錯，只保留重新解析的月份
      console.log(`  ♻ 新版解析器首次運行：以 ${freshMonths} 個月重新解析的資料重建 monthly.csv（捨棄舊有 ${rows.length} 行未能重新下載的資料）`);
      rows = [];
      try { fs.rmSync('data/name_map.json', { force: true }); } catch (e) {} // 舊的名稱配對記憶可能指向誤歸類的基金
      fs.writeFileSync(PARSER_FLAG, 'v2 ' + new Date().toISOString() + '\n');
    } else console.log(`  ⚠ 只成功重新解析 ${freshMonths} 個月，暫不重建（下次運行會再試）`);
  }
  const key = r => (r.provider || 'hangseng') + '|' + r.date + '|' + r.fund;
  const map = new Map(rows.map(r => [{ ...r, provider: r.provider || 'hangseng' }].map(x => [key(x), x])[0]));
  monthly.forEach(r => map.set(key(r), r));
  const all = [...map.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.fund < b.fund ? -1 : 1);
  writeCsv('data/monthly.csv', ['provider', 'date', 'fund', 'price'], all);
}

console.log('▶ 2. 抓取最新每日價格（恒生網頁 ＋ 經濟日報／信安每日價目）');
const newDaily = [];
try { newDaily.push(...await scrapeHangSeng()); } catch (e) { console.log('✘ 恒生網頁讀取失敗：' + e.message); }
try { newDaily.push(...await scrapeOtherDaily()); } catch (e) { console.log('✘ 其他受託人每日價格讀取失敗：' + e.message); }
{
  let oldRows = readCsv('data/daily.csv').map(r => ({ ...r, provider: r.provider || 'hangseng' }));
  // 清走之前誤收入恒生的其他公司基金
  { const n0 = oldRows.length; oldRows = oldRows.filter(r => !(r.provider === 'hangseng' && OTHER_BRAND.test(r.fund))); if (n0 > oldRows.length) console.log(`  ♻ 清走恒生數據內其他公司的基金 ${n0 - oldRows.length} 行`); }
  // 日期核對：(1) 不收未來日期（日月倒轉等解析錯誤）；(2) 恒生網頁找不到日期而價格與上一日完全相同 → 只是舊價，不另記一日
  { const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    for (let i = newDaily.length - 1; i >= 0; i--) if (newDaily[i].date > today) { console.log(`  ⚠ 略過未來日期 ${newDaily[i].provider}｜${newDaily[i].fund}｜${newDaily[i].date}`); newDaily.splice(i, 1); }
    const hs = newDaily.filter(r => r.guessed);
    if (hs.length) {
      const lastD = oldRows.filter(r => r.provider === 'hangseng' && r.date < hs[0].date).reduce((m, r) => r.date > m ? r.date : m, '');
      const prev = new Map(oldRows.filter(r => r.provider === 'hangseng' && r.date === lastD).map(r => [r.fund, +r.bid]));
      const same = hs.filter(r => prev.has(r.fund) && Math.abs(+r.bid - prev.get(r.fund)) < 1e-9).length;
      if (prev.size && same >= hs.length * 0.9) { newDaily.splice(0, newDaily.length, ...newDaily.filter(r => !r.guessed)); console.log(`  ℹ 恒生網頁未見價格日期，而價格與 ${lastD} 相同，視為未有新價`); }
      else console.log(`  ⚠ 恒生網頁未見價格日期，暫以 ${hs[0].date} 記錄`);
    }
    newDaily.forEach(r => delete r.guessed); }
  // 一次性清理（2026-12）：上一版把永明 A／B 類對調、把東亞行業計劃的基金配入東亞集成信託。
  // 這兩間的每日價都是最近幾日才開始有，全部刪除並忘記舊配對，重新抓取及配對
  const FIX_FLAG = 'data/daily_fix_v3.flag';
  if (!fs.existsSync(FIX_FLAG)) {
    const redo = new Set(['sunlife', 'bea', 'principal']), n0 = oldRows.length;
    oldRows = oldRows.filter(r => !redo.has(r.provider));
    try { const nm = JSON.parse(fs.readFileSync('data/name_map.json', 'utf8')); redo.forEach(p => delete nm[p]); fs.writeFileSync('data/name_map.json', JSON.stringify(nm, null, 2) + '\n'); } catch (e) {}
    fs.writeFileSync(FIX_FLAG, 'v3 ' + new Date().toISOString() + '\n');
    console.log(`  ♻ 一次性清理：刪除永明／東亞／BCT800 的每日價 ${n0 - oldRows.length} 行並重新配對`);
  }
  // 一次性清理 v4：上一版把經濟日報「明智之選／易富之選」的價格當作 BCT 800 系列，刪除 BCT 800 及 BCT 積金之選的全部每日價
  const FIX4 = 'data/daily_fix_v4.flag';
  if (!fs.existsSync(FIX4)) {
    const redo = new Set(['principal', 'bct']), n0 = oldRows.length;
    oldRows = oldRows.filter(r => !redo.has(r.provider));
    try { const nm = JSON.parse(fs.readFileSync('data/name_map.json', 'utf8')); redo.forEach(p => delete nm[p]); fs.writeFileSync('data/name_map.json', JSON.stringify(nm, null, 2) + '\n'); } catch (e) {}
    fs.writeFileSync(FIX4, 'v4 ' + new Date().toISOString() + '\n');
    if (n0 > oldRows.length) console.log(`  ♻ 一次性清理：刪除 BCT 800／BCT 積金之選的錯誤每日價 ${n0 - oldRows.length} 行`);
  }
  const key = r => r.provider + '|' + r.date + '|' + r.fund;
  const before = new Set(oldRows.map(key));
  // 統一名稱（包括修正舊數據中被拆開的恒生基金名稱）
  const merged = canonicalizeDaily([...oldRows, ...newDaily.map(({ src, ...r }) => r)], readCsv('data/monthly.csv'));
  const added = merged.filter(r => !before.has(key(r))).length;
  const all = merged.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.fund < b.fund ? -1 : 1);
  writeCsv('data/daily.csv', ['provider', 'date', 'fund', 'bid', 'offer'], all);
  console.log(`  每日資料：新加入 ${added} 行，總計 ${all.length} 行`);
}

console.log('▶ 2b. 更新公開市場影子標的（ETF）真實日線 OHLC 與成交量');
try { await updateBenchmarks(); } catch (e) { console.log('✘ 影子標的更新失敗（不影響強積金數據）：' + e.message); }

console.log('▶ 2c. 自動判斷宏觀情境（利率、地緣政治、AI 週期、內地政策）');
try { await updateMacroOutlook(); } catch (e) { console.log('✘ 宏觀情境更新失敗（沿用上次設定）：' + e.message); }

console.log('▶ 3. 執行全港 11 間公司長線趨勢與轉勢預警分析');
const BENCH_SERIES = loadBenchSeries();
const analysis = runAnalysis(readCsv('data/daily.csv'), readCsv('data/monthly.csv'));
console.log(`  ✔ 成功完成 ${analysis.length} 隻基金的多維度量化分析`);

const prevFile = 'data/signals.json';
const prevData = fs.existsSync(prevFile) ? JSON.parse(fs.readFileSync(prevFile, 'utf8')) : { funds: [] };
const prevMap = new Map((prevData.funds || []).map(f => [f.key, f]));

const flips = [];
for (const cur of analysis) {
  if (!cur.isEquity) continue;
  const prev = prevMap.get(cur.key);
  if (prev && prev.state !== cur.state && ['BULL', 'BEAR', 'RISING', 'FADING'].includes(cur.state)) {
    flips.push({ ...cur, oldState: prev.state });
  }
}

const providerLabel = id => (TARGET_SCHEMES.find(s => s.id === id) || {}).label || id;
const topAll = analysis
  .filter(f => f.isEquity && f.mom6 !== null)
  .sort((a, b) => b.score - a.score)
  .slice(0, 5);

fs.writeFileSync(prevFile, JSON.stringify({ updated: new Date().toISOString(), funds: analysis }, null, 2) + '\n');
fs.writeFileSync('data/status.json', JSON.stringify({ updated: new Date().toISOString(), flipsCount: flips.length }) + '\n');

const latestDate = analysis.reduce((m, f) => f.date > m ? f.date : m, '') || new Date().toISOString().slice(0, 10);
let reportLines = [
  `📊 <b>全港 MPF 長線趨勢與轉勢預警 (${latestDate})</b>`,
  ``,
  `🏆 <b>全場綜合強勢 Top 5 股票基金：</b>`
];
topAll.forEach((f, idx) => {
  reportLines.push(`${idx + 1}. [${providerLabel(f.provider)}] ${f.name}: 6月 <b>${f.mom6 > 0 ? '+' : ''}${f.mom6}%</b> | 3月 ${f.mom3 > 0 ? '+' : ''}${f.mom3}%`);
});

if (flips.length > 0) {
  reportLines.push(``, `🚨 <b>重要轉勢預警（正在轉強 / 轉差）：</b>`);
  flips.slice(0, 10).forEach(f => {
    const mapTxt = {
      RISING: '🚀 <b>加速轉強</b>（3月動能超越6月＋均線向上）',
      BULL: '🟢 <b>突破牛市 (+2%)</b> → 穩步強勢',
      FADING: '⚠️ <b>高位轉差</b>（回撤超6%或近季轉負）',
      BEAR: '🔴 <b>跌穿熊市 (-2%)</b> → 建議避險'
    };
    reportLines.push(`• [${providerLabel(f.provider)}] <b>${f.name}</b>: ${mapTxt[f.state]}`);
  });
  const msg = reportLines.join('\n');
  await sendTelegram(msg);
  // 已啟用每月強弱名單（設有 SUBS_KEY）時，舊版牛熊轉勢不再開 GitHub Issue（與 Telegram 一致，避免互相矛盾及電郵通知轟炸）
  if (!process.env.SUBS_KEY || process.env.FORCE_NOTIFY === 'true') fs.writeFileSync('alert_issue.md', msg.replace(/<b>/g, '**').replace(/<\/b>/g, '**'));
} else if (process.env.FORCE_NOTIFY === 'true') {
  await sendTelegram(reportLines.join('\n') + '\n\n✅ 系統運作正常（今日無新轉勢訊號）');
}
