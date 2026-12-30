const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('../constants');
const { missingConfigError, parseCategoryLabel } = require('./config');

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

/** 案件名を空白（全角・半角）区切りのタグに分け、大文字・小文字を区別せず比較できる形にする */
function tokenize(project) {
  return String(project || '')
    .split(/[\s\u3000]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

/**
 * 案件名・日付から対応表で種別を決定する。
 * 対応表の案件名のタグがすべてログの案件名に含まれていれば一致（順序は問わない）。
 * 複数一致した場合の優先順: タグ数が多い（具体的）→ 期間付き → 開始日が新しい
 * 対応表に有効な "category"（例: "A4"）があれば、業務カテゴリの強制指定として category に返す。
 */
function resolveByMapping(project, date) {
  const cfg = loadProjectTypes();
  if (!cfg || !project) return null;
  const have = new Set(tokenize(project));
  const hits = [];
  for (const m of cfg.mappings) {
    if (!m || !cfg.types[m.type]) continue;
    if (m.from && date < m.from) continue;
    if (m.to && date > m.to) continue;
    const want = tokenize(m.project);
    if (want.length === 0 || !want.every((t) => have.has(t))) continue;
    hits.push({ m, size: new Set(want).size });
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => {
    if (a.size !== b.size) return b.size - a.size;
    const spec = (x) => (x.m.from || x.m.to ? 1 : 0);
    if (spec(a) !== spec(b)) return spec(b) - spec(a);
    return (b.m.from || '').localeCompare(a.m.from || '');
  });
  const { type, category } = hits[0].m;
  const result = { kind: 'code', code: type };
  const label = category ? parseCategoryLabel(String(category).toUpperCase()) : null;
  if (label) result.category = label;
  return result;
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
 * logs（入力ログ）が行数一致で渡された場合、案件名が空のログは自社業務として「-」にする
 * （AIが案件名を「自社」と補い、B3等に分類した場合も「要確認」にしない）。
 */
function applyProjectTypes(lines, logs) {
  const aligned = Array.isArray(logs) && logs.length === lines.length;
  return lines.map((line, idx) => {
    const dateMatch = line.match(/^\[(\d{4}-\d{2}-\d{2})\]/);
    if (!dateMatch || !isEnabledFor(dateMatch[1])) return line;

    const fields = line.split('|');
    if (fields.length < 5) return line;
    if (!fields[3].trim().match(/^([A-E]\d*)\./)) return line;

    const typeField = extractTypeField(line);
    const base = fields
      .filter((_, i) => !typeField || i !== typeField.index)
      .map((f) => f.trim());

    // 対応表でカテゴリが強制指定されている案件は、AIの判定より優先する
    // 照合は入力ログの案件名で行う（AIが出力の案件名からタグを落とすことがあるため）
    const inputProject = aligned ? String(logs[idx].project || '').trim() : '';
    const mapped = resolveByMapping(inputProject || base[1], dateMatch[1]);
    if (mapped && mapped.category) base[3] = mapped.category;
    const major = base[3].match(/^([A-E])\d*\./)[1];

    const noProject = aligned && !String(logs[idx].project || '').trim();

    let parsed;
    if (noProject || !['A', 'B'].includes(major)) {
      parsed = { kind: 'none' };
    } else {
      parsed = mapped;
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
