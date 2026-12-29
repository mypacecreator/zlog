const fs = require('fs');
const path = require('path');
const { ARCHIVES_DIR } = require('../constants');

function ensureArchivesDir() {
  if (!fs.existsSync(ARCHIVES_DIR)) fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
}

function lineKey(line) {
  const m = line.match(/^\[(\d{4}-\d{2}-\d{2})\]\s+(\d{2}:\d{2})-(\d{2}:\d{2})/);
  return m ? `${m[1]}|${m[2]}|${m[3]}` : null;
}

function getArchiveFilePath(date) {
  return path.join(ARCHIVES_DIR, `${date.substring(0, 7)}.md`);
}

function appendToArchive(date, lines) {
  ensureArchivesDir();
  const filePath = getArchiveFilePath(date);
  const heading = `## ${date}: 実績報告`;

  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';

  if (!content.includes(heading)) {
    const prefix = content && !content.endsWith('\n\n')
      ? (content.endsWith('\n') ? '\n' : '\n\n')
      : '';
    content += `${prefix}${heading}\n`;
  }

  // 重複判定: 同一日セクション内の「日付＋開始＋終了」をキーにする
  // （手動修正・案件種別の付与有無で行文字列が変わっても重複させず、既存行を温存する）
  const sectionStart = content.indexOf(heading);
  const sectionRest = content.slice(sectionStart);
  const sectionEndOffset = sectionRest.indexOf('\n## ', 1);
  const sectionText = sectionEndOffset === -1 ? sectionRest : sectionRest.slice(0, sectionEndOffset);
  const existingKeys = new Set();
  const existingLines = new Set();
  for (const l of sectionText.split('\n')) {
    existingLines.add(l);
    const k = lineKey(l);
    if (k) existingKeys.add(k);
  }
  const seen = new Set();
  const newLines = [];
  for (const l of lines) {
    const k = lineKey(l) || l;
    if (seen.has(k) || existingKeys.has(k) || existingLines.has(l)) continue;
    seen.add(k);
    newLines.push(l);
  }

  if (newLines.length === 0) {
    console.warn('アーカイブに同じ時間帯の記録が既に存在します（スキップ。内容の訂正は `zlog fix` を使用してください）');
    return;
  }

  // セクション末尾（次の見出し直前）に挿入
  const nextHeadingOffset = sectionRest.indexOf('\n## ', 1);
  const insertPos = nextHeadingOffset === -1
    ? content.length
    : sectionStart + nextHeadingOffset + 1;

  const insertedLines = newLines.map((l) => `${l}\n`).join('');
  content = `${content.slice(0, insertPos)}${insertedLines}${content.slice(insertPos)}`;
  fs.writeFileSync(filePath, content, 'utf-8');
}

function readArchiveSection(date) {
  const filePath = getArchiveFilePath(date);
  if (!fs.existsSync(filePath)) return '';
  const heading = `## ${date}: 実績報告`;
  const content = fs.readFileSync(filePath, 'utf-8');
  const start = content.indexOf(heading);
  if (start === -1) return '';
  const rest = content.slice(start);
  const nextHeading = rest.indexOf('\n## ', 1);
  return nextHeading === -1 ? rest.trimEnd() : rest.slice(0, nextHeading).trimEnd();
}

function parseArchiveLine(line) {
  const match = line.match(/^\[(\d{4}-\d{2}-\d{2})\]\s+(\d{2}:\d{2})-(\d{2}:\d{2})[^|]*\|[^|]*\|[^|]*\|\s*([A-E]\d*)\./);
  if (!match) return null;
  // 案件種別は 2027年以降の行のみ。旧形式の行は null（案件種別なし）
  // 行全体ではなく、区切り（|）で分けた独立フィールドから判定する（作業内容中の文字列を誤読しない）
  const typeFields = line
    .split('|')
    .slice(4)
    .map((f) => f.trim().match(/^案件種別[：:]\s*(.*)$/))
    .filter(Boolean);
  const typeMatch = typeFields.length > 0 ? typeFields[typeFields.length - 1] : null;
  return {
    date: match[1],
    startTime: match[2],
    endTime: match[3],
    categoryCode: match[4],
    projectType: typeMatch ? typeMatch[1] : null,
  };
}

/**
 * 集計用にアーカイブ行を解析する（所要時間・案件名を含む）
 * projectType: 旧形式の行は null
 */
function parseArchiveEntry(line) {
  const base = parseArchiveLine(line);
  if (!base) return null;
  const fields = line.split('|');
  // 所要時間は独立したフィールド（完全一致）から読む。案件名・作業内容中の「所要：○分」は無視する
  const durFields = fields
    .slice(4)
    .map((f) => f.trim().match(/^所要[：:]\s*(\d+)\s*分$/))
    .filter(Boolean);
  const dur = durFields.length > 0 ? durFields[durFields.length - 1] : null;
  return { ...base, project: fields[1].trim(), minutes: dur ? parseInt(dur[1], 10) : 0 };
}

/** 月（YYYY-MM）のアーカイブ全行を返す。ファイルがなければ null */
function readArchiveMonth(yearMonth) {
  const filePath = getArchiveFilePath(`${yearMonth}-01`);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf-8').split('\n').filter((l) => l.trim() && !l.startsWith('##'));
}

function getArchiveLines(date) {
  const section = readArchiveSection(date);
  if (!section) return [];
  return section.split('\n').filter((l) => l.trim() && !l.startsWith('##'));
}

/**
 * アーカイブ行を更新する。業務カテゴリと案件種別は独立して変更できる。
 * @param {{category?: string, projectType?: string}} changes
 */
function updateArchiveLine(date, index, changes) {
  const filePath = getArchiveFilePath(date);
  const heading = `## ${date}: 実績報告`;
  const allLines = fs.readFileSync(filePath, 'utf-8').split('\n');

  let inSection = false;
  let dataLinesSeen = 0;
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i] === heading) { inSection = true; continue; }
    if (inSection && allLines[i].startsWith('## ')) break;
    if (inSection && allLines[i].trim()) {
      if (dataLinesSeen === index) {
        const fields = allLines[i].split('|');
        if (changes.category) fields[3] = ` ${changes.category} `;
        if (changes.projectType) {
          const value = ` 案件種別：${changes.projectType}`;
          const ti = fields.findIndex((f, n) => n >= 4 && /^\s*案件種別[：:]/.test(f));
          if (ti >= 0) fields[ti] = value;
          else {
            // 旧形式の行は末尾に追加（直前フィールドの末尾空白を整える）
            fields[fields.length - 1] = fields[fields.length - 1].trimEnd() + ' ';
            fields.push(value);
          }
        }
        allLines[i] = fields.join('|');
        break;
      }
      dataLinesSeen++;
    }
  }

  fs.writeFileSync(filePath, allLines.join('\n'), 'utf-8');
}

module.exports = { appendToArchive, readArchiveSection, parseArchiveLine, parseArchiveEntry, readArchiveMonth, getArchiveLines, updateArchiveLine };
