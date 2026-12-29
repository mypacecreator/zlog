const { readAllLogs } = require('../utils/csv');
const { resolveTargetDate } = require('../utils/time');
const { readArchiveSection, parseArchiveLine } = require('../utils/archive');
const { loadProjectTypes, parseTypeInput, toLabel } = require('../utils/projectTypes');

async function handleList(options) {
  const date = resolveTargetDate(options.date);
  const allLogs = readAllLogs(date);
  const targetDateLogs = allLogs.filter((l) => l.date === date);

  let filteredLogs = targetDateLogs;

  let typeLabel = null;
  if (options.type) {
    const parsed = loadProjectTypes() ? parseTypeInput(options.type) : null;
    if (!parsed) {
      console.error(`エラー: 案件種別 "${options.type}" が見つかりません（P1〜P6、?（要確認）、-（該当なし））。`);
      process.exitCode = 1;
      return;
    }
    typeLabel = toLabel(parsed);
  }

  if (options.category || typeLabel) {
    const categoryPrefix = options.category ? options.category.toUpperCase() : null;
    const archiveSection = readArchiveSection(date);

    if (!archiveSection) {
      console.error(`${date} のアーカイブが見つかりません。先に \`zlog summarize\` を実行してください。`);
      process.exitCode = 1;
      return;
    }

    const matchedKeys = new Set(
      archiveSection
        .split('\n')
        .map(parseArchiveLine)
        .filter((e) => e && (!categoryPrefix || e.categoryCode.startsWith(categoryPrefix)))
        .filter((e) => !typeLabel || e.projectType === typeLabel)
        .map((e) => `${e.date}|${e.startTime}|${e.endTime}`)
    );

    filteredLogs = targetDateLogs.filter((l) =>
      matchedKeys.has(`${l.date}|${l.startTime}|${l.endTime}`)
    );
  }

  if (filteredLogs.length === 0) {
    console.error(`${date} の該当ログが見つかりません。`);
    process.exitCode = 1;
    return;
  }

  const label =
    (options.category ? ` [カテゴリ: ${options.category.toUpperCase()}]` : '') +
    (typeLabel ? ` [案件種別: ${typeLabel}]` : '');
  console.error(`\n${date}のログ${label} (${filteredLogs.length}件)\n`);

  filteredLogs.forEach((log) => {
    console.log(log.rawLine);
  });

  console.error('');
}

module.exports = { handleList };
