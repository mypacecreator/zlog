const { resolveTargetDate } = require('../utils/time');
const { getArchiveLines, updateArchiveLine } = require('../utils/archive');
const { parseCategoryLabel } = require('../utils/config');
const { loadProjectTypes, parseTypeInput, toLabel, extractTypeField } = require('../utils/projectTypes');

async function handleFix(options, lineNum, categoryCode) {
  const date = resolveTargetDate(options.date);
  const lines = getArchiveLines(date);

  if (lines.length === 0) {
    console.error(`${date} のアーカイブが見つかりません。先に \`zlog summarize\` を実行してください。`);
    process.exit(1);
  }

  if (!lineNum) {
    lines.forEach((line, i) => console.log(`${i + 1}. ${line.trim()}`));
    return;
  }

  if (!/^\d+$/.test(lineNum)) {
    console.error(`エラー: 行番号には正の整数を指定してください。`);
    process.exit(1);
  }
  const idx = parseInt(lineNum, 10) - 1;
  if (idx < 0 || idx >= lines.length) {
    console.error(`エラー: 行番号 ${lineNum} は範囲外です（1〜${lines.length}）。`);
    process.exit(1);
  }

  if (!categoryCode && !options.type) {
    console.error('エラー: カテゴリコード（例: A1, B4）または --type を指定してください。');
    process.exit(1);
  }

  const changes = {};
  const fields = lines[idx].split('|');

  if (categoryCode) {
    const newLabel = parseCategoryLabel(categoryCode.toUpperCase());
    if (!newLabel) {
      console.error(`エラー: カテゴリコード "${categoryCode}" が見つかりません。`);
      process.exit(1);
    }
    changes.category = newLabel;
  }

  if (options.type) {
    if (!loadProjectTypes()) {
      console.error('エラー: config/project-types.json を読み込めないため案件種別は使用できません（JSONの形式を確認してください）。');
      process.exit(1);
    }
    const parsed = parseTypeInput(options.type);
    if (!parsed) {
      console.error(`エラー: 案件種別 "${options.type}" が見つかりません（P1〜P6、?（要確認）、-（該当なし））。`);
      process.exit(1);
    }
    changes.projectType = toLabel(parsed);
  }

  const oldCategory = fields[3]?.trim() ?? '';
  const oldType = extractTypeField(lines[idx])?.value ?? '（なし）';

  updateArchiveLine(date, idx, changes);
  if (changes.category) {
    console.log(`✓ ${lineNum}件目のカテゴリを変更しました: ${oldCategory} → ${changes.category}`);
  }
  if (changes.projectType) {
    console.log(`✓ ${lineNum}件目の案件種別を変更しました: ${oldType} → ${changes.projectType}`);
  }
}

module.exports = { handleFix };
