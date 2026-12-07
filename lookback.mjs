// 規則穩健度測試：用你的真實強積金價格，比較三組做法的過往成績
//   A. 回看期：3／6／9／12 個月升幅（頭 2 名、各 50%）
//   B. 持有比例：只持第 1 名 100%；頭 2 名 70/30、60/40、50/50（名次較前的一隻佔較多）
//   C. 轉換延誤：月底即時、遲 7 日、遲 14 日才完成轉換
// 用法：node lookback.mjs（由 GitHub Actions「規則穩健度測試」執行）
// 結果：debug/lookback_report.md；有設定 TG_BOT_TOKEN 及 TG_CHAT_ID 時，同時把摘要發給管理員
// 只讀取數據，不改動正式名單（data/rotation.json）及用戶資料
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const DATA = process.env.RADAR_DATA || 'data';
const GROUPS = [
  { id: 'A', title: '回看期（頭 2 名、各 50%）', items: [
    { label: '3 個月', env: { RADAR_LOOK: '3' } }, { label: '6 個月（現用）', env: {}, current: true },
    { label: '9 個月', env: { RADAR_LOOK: '9' } }, { label: '12 個月', env: { RADAR_LOOK: '12' } }] },
  { id: 'B', title: '持有比例（6 個月升幅；已持有的跌出頭 3 名才換）', items: [
    { label: '只持第 1 名 100%', env: { RADAR_TOP: '1' } }, { label: '頭 2 名 70/30', env: { RADAR_W: '0.7,0.3' } },
    { label: '頭 2 名 60/40', env: { RADAR_W: '0.6,0.4' } }, { label: '頭 2 名 50/50（現用）', env: {}, current: true }] },
  { id: 'C', title: '轉換延誤（6 個月、頭 2 名各 50%）', items: [
    { label: '月底即時轉換（現用回測假設）', env: {}, current: true }, { label: '遲 7 日', env: { RADAR_DELAY_DAYS: '7' } },
    { label: '遲 14 日', env: { RADAR_DELAY_DAYS: '14' } }] },
];
const pct = v => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
const pp = v => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1);
const med = a => { const b = a.filter(x => x != null && isFinite(x)).sort((x, y) => x - y); if (!b.length) return null; const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

// 1. 逐個做法計一次（寫入暫存檔）
let n = 0;
for (const g of GROUPS) for (const it of g.items) {
  const file = `_rb_${++n}.json`;
  execFileSync(process.execPath, ['radar.mjs', 'build'], { env: { ...process.env, ...it.env, RADAR_ROT_FILE: file }, stdio: 'ignore' });
  it.rot = JSON.parse(fs.readFileSync(`${DATA}/${file}`, 'utf8'));
  fs.rmSync(`${DATA}/${file}`, { force: true });
}

// 2. 每組：每間公司只比較組內所有做法都有成績的同一段時間
function evalGroup(g) {
  const provs = [...new Set(g.items.flatMap(it => Object.keys(it.rot.providers)))].filter(p => g.items.every(it => it.rot.providers[p]));
  const rows = provs.map(p => {
    const hs = g.items.map(it => (it.rot.providers[p].history || []).filter(h => h.ret != null));
    const start = hs.map(h => h[0]?.ym || '9999').sort().pop();
    const res = g.items.map((it, i) => {
      const h = hs[i].filter(x => x.ym >= start);
      let eq = 1, peak = 1, mdd = 0, ew = 1, months = 0; const years = {};
      for (const x of h) {
        eq *= 1 + x.ret; ew *= 1 + x.ew; months += x.months || 1;
        if (eq > peak) peak = eq; else mdd = Math.max(mdd, 1 - eq / peak);
        const y = x.ym.slice(0, 4); (years[y] = years[y] || { r: 1, e: 1 }); years[y].r *= 1 + x.ret; years[y].e *= 1 + x.ew;
      }
      const yrs = months / 12, yv = Object.values(years), v = it.rot.providers[p];
      return { ann: yrs >= 1 ? Math.pow(eq, 1 / yrs) - 1 : null, ewAnn: yrs >= 1 ? Math.pow(ew, 1 / yrs) - 1 : null, mdd, months, sw: v.perf.switchesPerYear,
        win: yv.filter(y => y.r > y.e).length, ny: yv.length, cov: v.perf.delayCoverage, now: v.picks.map(x => x ? (x.zh || x.name) : '保守基金').join('、') };
    });
    return { p, label: g.items[0].rot.providers[p].label, start, res };
  }).filter(r => r.res[0].months >= 12)
    // 延誤測試只計有每日價的公司（至少一半月份有月底後的每日價）；只有月底價的公司無法模擬延誤
    .filter(r => g.id !== 'C' || r.res.slice(1).every(x => (x.cov ?? 0) >= 0.5));
  const best = g.items.map(() => 0);
  rows.forEach(r => { let b = 0; r.res.forEach((x, i) => { if ((x.ann ?? -9) > (r.res[b].ann ?? -9)) b = i; }); best[b]++; });
  const sum = g.items.map((it, i) => ({ label: it.label, current: it.current, ann: med(rows.map(r => r.res[i].ann)), ex: med(rows.map(r => r.res[i].ann - r.res[i].ewAnn)),
    mdd: med(rows.map(r => r.res[i].mdd)), sw: med(rows.map(r => r.res[i].sw)), win: rows.reduce((a, r) => a + r.res[i].win, 0), ny: rows.reduce((a, r) => a + r.res[i].ny, 0),
    best: best[i], cov: med(rows.map(r => r.res[i].cov)) }));
  return { rows, sum };
}
const R = GROUPS.map(g => ({ g, ...evalGroup(g) }));

// 3. 解讀
const cur = s => s.find(x => x.current);
function verdict(g, sum) {
  const c = cur(sum), anns = sum.map(s => s.ann).filter(x => x != null);
  if (!anns.length || !c) return g.id === 'C' ? '每日價歷史仍未足一年，未能模擬轉換延誤；數據累積多些後再跑。' : '數據不足，未能比較。';
  if (g.id === 'A') {
    const spread = Math.max(...anns) - Math.min(...anns), allBeat = sum.every(s => (s.ex ?? -1) > 0);
    return allBeat && spread <= 0.03 ? `全部回看期都跑贏平均持有，年回報相差只有約 ${(spread * 100).toFixed(1)} 個百分點：結果對回看期不敏感，方法較穩健。`
      : allBeat ? `全部回看期都跑贏平均持有，但年回報相差約 ${(spread * 100).toFixed(1)} 個百分點：方向一致，但月數選擇影響不小，要保守看待。`
      : '並非所有回看期都跑贏平均持有：結果對回看期敏感，6 個月的成績可能有運氣成分。';
  }
  if (g.id === 'B') {
    const top = sum.reduce((m, s) => (s.ann ?? -9) > (m.ann ?? -9) ? s : m), safe = sum.reduce((m, s) => (s.mdd ?? 9) < (m.mdd ?? 9) ? s : m);
    return `年回報最高：${top.label}（${pct(top.ann)}，最大跌幅 ${(top.mdd * 100).toFixed(0)}%）；最大跌幅最小：${safe.label}（${(safe.mdd * 100).toFixed(0)}%）。`
      + (Math.abs((top.ann ?? 0) - (c.ann ?? 0)) < 0.01 ? '各比例回報相差不足 1 個百分點，維持 50/50 已經足夠。' : '集中持有回報較高通常亦伴隨較大跌幅，要按自己能承受的波幅選擇。');
  }
  const d7 = sum[1], d14 = sum[2], cov = sum.find(s => s.cov != null)?.cov;
  return `遲 7 日轉換年回報 ${pp((d7.ann ?? 0) - (c.ann ?? 0))} 個百分點，遲 14 日 ${pp((d14.ann ?? 0) - (c.ann ?? 0))} 個百分點（與月底即時轉換比較）。`
    + (cov != null && cov < 0.8 ? `注意：只有約 ${Math.round(cov * 100)}% 的月份有每日價可模擬延誤，其餘月份當作沒有延誤，實際影響可能更大。` : '')
    + '（只計有每日價的公司；海通及 BCT 等只有月底價的公司未能模擬。）';
}

// 4. 報告
const md = ['# 規則穩健度測試', '', `產生時間：${new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')}（香港時間）`, '',
  '用你倉庫內的真實價格，每次只改變一樣設定，其餘規則不變。每組內每間公司只比較所有做法都有成績的同一段時間；「平均持有」＝同期平均持有該公司全部股票基金。', ''];
for (const { g, rows, sum } of R) {
  md.push(`## ${g.id}. ${g.title}`, '', '| 做法 | 年回報（中位數） | 比平均持有多 | 最大跌幅 | 每年換基金 | 跑贏平均持有的年份 | 回報最高的公司數 |', '|---|---|---|---|---|---|---|');
  sum.forEach(s => md.push(`| ${s.label} | ${pct(s.ann)} | ${pp(s.ex)} | ${s.mdd == null ? '—' : (s.mdd * 100).toFixed(0) + '%'} | ${s.sw ?? '—'} | ${s.win}／${s.ny} | ${s.best}／${rows.length} |`));
  md.push('', `**解讀：**${verdict(g, sum)}`, '', '<details><summary>各公司明細（年回報／最大跌幅）</summary>', '', `| 公司 | 期間 | ${g.items.map(i => i.label).join(' | ')} | 平均持有 |`, `|---|---|${g.items.map(() => '---').join('|')}|---|`);
  rows.forEach(r => md.push(`| ${r.label} | ${r.start.slice(0, 7)} 起 ${(r.res[0].months / 12).toFixed(1)} 年 | ${r.res.map(x => `${pct(x.ann)}／${(x.mdd * 100).toFixed(0)}%`).join(' | ')} | ${pct(r.res[0].ewAnn)} |`));
  if (g.id !== 'C') { md.push('', `| 公司 | 現時名單：${g.items.map(i => i.label).join(' | ')} |`, `|---|${g.items.map(() => '---').join('|')}|`); rows.forEach(r => md.push(`| ${r.label} | ${r.res.map(x => x.now).join(' | ')} |`)); }
  md.push('', '</details>', '');
}
md.push('---', '', '數據期間短（多數公司只有數年），即使結果穩定亦不代表將來同樣有效。比例及延誤的結果只反映過往數據。只供參考，並非投資建議。');
fs.mkdirSync('debug', { recursive: true });
fs.writeFileSync('debug/lookback_report.md', md.join('\n') + '\n');
console.log(md.join('\n'));

// 5. Telegram 摘要（只發給管理員）
const TOKEN = process.env.TG_BOT_TOKEN, ADMIN = process.env.TG_CHAT_ID;
if (TOKEN && ADMIN) {
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const t = [`📐 <b>規則穩健度測試</b>（${R[0].rows.length} 間公司，各公司中位數）`];
  for (const { g, sum } of R) {
    t.push('', `<b>${g.id}. ${esc(g.title)}</b>`);
    sum.forEach(s => t.push(`• ${esc(s.label)}：年回報 ${pct(s.ann)}（比平均持有 ${pp(s.ex)}），最大跌幅 ${s.mdd == null ? '—' : (s.mdd * 100).toFixed(0) + '%'}，最佳 ${s.best} 間`));
    t.push(esc(verdict(g, sum)));
  }
  t.push('', '完整報告：GitHub 倉庫 debug/lookback_report.md', '只供參考，並非投資建議。');
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: ADMIN, text: t.join('\n'), parse_mode: 'HTML' }) }).then(x => x.json()).catch(e => ({ ok: false, description: e.message }));
  console.log(r.ok ? '✔ 已把摘要發到 Telegram' : '⚠ Telegram 發送失敗：' + r.description);
}
