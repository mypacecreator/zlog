const { resolveTargetDate } = require('../utils/time');
const { readArchiveMonth, parseArchiveEntry } = require('../utils/archive');
const { NONE_LABEL, UNKNOWN_LABEL } = require('../utils/projectTypes');

// 案件種別の状態（集計上の区分）
const LEGACY = '（案件種別なし：旧形式）';
const NONE = '該当なし（-）';
const UNKNOWN = '要確認';

function classify(entry) {
  const group = ['A', 'B'].includes(entry.categoryCode[0]) ? entry.categoryCode[0] : 'other';
  let status;
  if (entry.projectType === null) status = LEGACY;
  else if (entry.projectType === NONE_LABEL) status = NONE;
  else if (entry.projectType === UNKNOWN_LABEL) status = UNKNOWN;
  else status = entry.projectType;
  return { group, status };
}

function fmt(min) {
  if (!min) return '-';
  return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`;
}

function pad(str, width) {
  // 全角を2幅として換算
  const w = [...str].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, width - w));
}

function printTable(headers, rows) {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) =>
    Math.max(...all.map((r) => [...String(r[i])].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0))),
  );
  const line = (r) => r.map((c, i) => pad(String(c), widths[i])).join(' | ');
  console.log(line(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('-+-'));
  rows.forEach((r) => console.log(line(r)));
}

async function handleStats(options) {
  const yearMonth = options.month || resolveTargetDate(undefined).substring(0, 7);
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    console.error('エラー: --month は YYYY-MM 形式で指定してください。');
    process.exitCode = 1;
    return;
  }

  const lines = readArchiveMonth(yearMonth);
  if (!lines) {
    console.error(`${yearMonth} のアーカイブが見つかりません。先に \`zlog summarize\` を実行してください。`);
    process.exitCode = 1;
    return;
  }

  const entries = lines.map(parseArchiveEntry).filter(Boolean);
  if (entries.length === 0) {
    console.error(`${yearMonth} に集計対象の行がありません。`);
    process.exitCode = 1;
    return;
  }

  // 案件種別別（A系/B系/その他を混ぜずに別列で集計）
  const byStatus = new Map();
  // 案件別（案件名×案件種別）
  const byProject = new Map();
  const totals = { A: 0, B: 0, other: 0 };

  for (const e of entries) {
    const { group, status } = classify(e);
    totals[group] += e.minutes;

    if (!byStatus.has(status)) byStatus.set(status, { A: 0, B: 0, other: 0 });
    byStatus.get(status)[group] += e.minutes;

    if (group !== 'other') {
      const key = `${e.project}\u0000${status}`;
      if (!byProject.has(key)) byProject.set(key, { project: e.project || '（案件名なし）', status, A: 0, B: 0 });
      byProject.get(key)[group] += e.minutes;
    }
  }

  // 並び順: 案件種別（定義順に近い順＝ラベル昇順）→ 要確認 → 旧形式 → 該当なし
  const rank = (s) => (s === UNKNOWN ? 1 : s === LEGACY ? 2 : s === NONE ? 3 : 0);
  const statusRows = [...byStatus.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([status, v]) => [status, fmt(v.A), fmt(v.B), fmt(v.other), fmt(v.A + v.B + v.other)]);

  console.log(`\n## ${yearMonth} 案件種別別 集計\n`);
  printTable(['案件種別', 'A系', 'B系', 'C〜E系', '合計'], statusRows);
  console.log('');
  printTable(
    ['', 'A系', 'B系', 'C〜E系', '合計'],
    [['合計', fmt(totals.A), fmt(totals.B), fmt(totals.other), fmt(totals.A + totals.B + totals.other)]],
  );

  const projectRows = [...byProject.values()]
    .sort((a, b) => a.project.localeCompare(b.project) || rank(a.status) - rank(b.status) || a.status.localeCompare(b.status))
    .map((p) => [p.project, p.status, fmt(p.A), fmt(p.B), fmt(p.A + p.B)]);

  if (projectRows.length > 0) {
    console.log(`\n## ${yearMonth} 案件別 集計（A/B系のみ）\n`);
    printTable(['案件', '案件種別', 'A系', 'B系', '合計'], projectRows);
  }

  const unknown = byStatus.get(UNKNOWN);
  const legacy = byStatus.get(LEGACY);
  console.log('');
  if (unknown) console.log(`⚠️  要確認が ${fmt(unknown.A + unknown.B + unknown.other)} あります。\`zlog list -t 要確認\` で確認し、\`zlog fix\` で訂正してください。`);
  if (legacy) console.log(`ℹ️  旧形式（案件種別なし）の行が ${fmt(legacy.A + legacy.B + legacy.other)} 含まれます。`);
  console.log('');
}

module.exports = { handleStats };
