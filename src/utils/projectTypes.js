const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('../constants');
const { missingConfigError } = require('./config');

// アーカイブ上の特殊値
const NONE_LABEL = '-'; // 案件種別が該当しない（自社業務・休憩等）
const UNKNOWN_LABEL = '要確認'; // 案件関連だが種別を特定できない
const FIELD_PREFIX = '案件種別：';

let cache;

/**
 * config/project-types.json を読み込む。
 * ファイルが無い場合はエラー（*.example.json のコピーを促す）。JSONとして不正な場合は null（機能無効）。
 * 機能を使わない場合は "enabledFrom" に遠い未来の日付（例: 9999-12-31）を設定する。
 */
function loadProjectTypes() {
  if (cache !== undefined) return cache;
  const file = path.join(CONFIG_DIR, 'project-types.json');
  if (!fs.existsSync(file)) throw missingConfigError('project-types.json');
  cache = null;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (json && json.types && typeof json.types === 'object') {
      cache = {
        enabledFrom: json.enabledFrom || null,
        types: json.types,
        mappings: Array.isArray(json.mappings) ? json.mappings : [],
      };
    }
  } catch (_) {
    cache = null;
  }
  return cache;
}

function resetCache() {
  cache = undefined;
}

/** 指定日に案件種別を付与する対象か */
function isEnabledFor(date) {
  const cfg = loadProjectTypes();
  if (!cfg) return false;
  return !cfg.enabledFrom || date >= cfg.enabledFrom;
}

/**
 * 入力（コード/表示名/特殊値）を正規化する
 * @returns {{kind:'none'|'unknown'|'code', code?:string}|null}
 */
function parseTypeInput(input) {
  const cfg = loadProjectTypes();
  if (!cfg || input == null) return null;
  const s = String(input).trim();
  if (!s) return null;
  if (['-', '－', 'ー', '―'].includes(s)) return { kind: 'none' };
  if (['?', '？', UNKNOWN_LABEL].includes(s)) return { kind: 'unknown' };
  const upper = s.toUpperCase();
  if (cfg.types[upper]) return { kind: 'code', code: upper };
  const hit = Object.entries(cfg.types).find(([, t]) => t.label === s);
  if (hit) return { kind: 'code', code: hit[0] };
  return null;
}

/** 正規化済みの値をアーカイブ保存用ラベルへ */
function toLabel(parsed) {
  if (!parsed) return null;
  if (parsed.kind === 'none') return NONE_LABEL;
  if (parsed.kind === 'unknown') return UNKNOWN_LABEL;
  return loadProjectTypes().types[parsed.code].label;
}

/** 案件名・日付から対応表で種別を決定する（具体的な案件・期間を優先） */
function resolveByMapping(project, date) {
  const cfg = loadProjectTypes();
  if (!cfg || !project) return null;
  const hits = cfg.mappings.filter(
    (m) =>
      m &&
      m.project === project &&
      cfg.types[m.type] &&
      (!m.from || date >= m.from) &&
      (!m.to || date <= m.to),
  );
  if (hits.length === 0) return null;
  // 期間指定ありを優先し、同条件なら開始日が新しいものを優先
  hits.sort((a, b) => {
    const spec = (x) => (x.from || x.to ? 1 : 0);
    if (spec(a) !== spec(b)) return spec(b) - spec(a);
    return (b.from || '').localeCompare(a.from || '');
  });
  return { kind: 'code', code: hits[0].type };
}

/** プロンプト用の案件種別体系テキスト */
function getProjectTypesPrompt() {
  const cfg = loadProjectTypes();
  if (!cfg) return '';
  const lines = ['## 案件種別体系（業務カテゴリとは独立した第2の分類軸）'];
  for (const [code, t] of Object.entries(cfg.types)) {
    lines.push(`- ${code}. ${t.label}: ${t.description}`);
  }
  return lines.join('\n');
}

/** アーカイブ行（文字列）の `案件種別：` フィールドを取り出す */
function extractTypeField(line) {
  const fields = line.split('|');
  for (let i = 4; i < fields.length; i++) {
    const m = fields[i].trim().match(/^案件種別[：:]\s*(.*)$/);
    if (m) return { index: i, value: m[1].trim() };
  }
  return null;
}

/**
 * summarize の出力行へ案件種別を確定付与する。
 * 優先順位: 業務カテゴリがA/B以外→「-」 / 対応表 / AI提案（有効コードのみ） / 要確認
 * 付与対象外の日付（enabledFrom 以前）や解析できない行は変更しない。
 */
function applyProjectTypes(lines) {
  return lines.map((line) => {
    const dateMatch = line.match(/^\[(\d{4}-\d{2}-\d{2})\]/);
    if (!dateMatch || !isEnabledFor(dateMatch[1])) return line;

    const fields = line.split('|');
    if (fields.length < 5) return line;
    const catMatch = fields[3].trim().match(/^([A-E]\d*)\./);
    if (!catMatch) return line;

    const typeField = extractTypeField(line);
    const base = fields
      .filter((_, i) => !typeField || i !== typeField.index)
      .map((f) => f.trim());

    let parsed;
    if (!['A', 'B'].includes(catMatch[1][0])) {
      parsed = { kind: 'none' };
    } else {
      parsed = resolveByMapping(base[1], dateMatch[1]);
      if (!parsed) {
        const ai = typeField ? parseTypeInput(typeField.value) : null;
        parsed = ai && ai.kind === 'code' ? ai : { kind: 'unknown' };
      }
    }
    return `${base.join(' | ')} | ${FIELD_PREFIX}${toLabel(parsed)}`;
  });
}

module.exports = {
  NONE_LABEL,
  UNKNOWN_LABEL,
  FIELD_PREFIX,
  loadProjectTypes,
  resetCache,
  isEnabledFor,
  parseTypeInput,
  toLabel,
  resolveByMapping,
  getProjectTypesPrompt,
  extractTypeField,
  applyProjectTypes,
};
