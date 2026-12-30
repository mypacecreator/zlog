const Anthropic = require("@anthropic-ai/sdk");
const { readAllLogs } = require("../utils/csv");
const { resolveTargetDate } = require("../utils/time");
const {
  getApiKey,
  getModel,
  getCategories,
  getClassificationFlow,
  getPromptTemplate,
} = require("../utils/config");
const { appendToArchive, readArchiveSection } = require("../utils/archive");
const {
  isEnabledFor,
  getProjectTypesPrompt,
  applyProjectTypes,
} = require("../utils/projectTypes");

function calcDuration(startTime, endTime) {
  const [sh, sm] = startTime.split(":").map(Number);
  const [eh, em] = endTime.split(":").map(Number);
  const mins = eh * 60 + em - (sh * 60 + sm);
  return mins >= 0 ? mins : 0;
}

function buildInputLines(logs) {
  return logs
    .map((log, i) => {
      const dur = calcDuration(log.startTime, log.endTime);
      return `${i + 1}. ${log.date},${log.startTime},${log.endTime},${log.project},${log.task},${dur}分`;
    })
    .join("\n");
}

function buildPrompt(logs, categories, withTypes) {
  const inputLines = buildInputLines(logs);
  const classificationFlow = getClassificationFlow();

  const systemParts = [
    "あなたは業務ログの整理専門AIです。",
    "ルール（絶対厳守）:",
    `- 入力が ${logs.length} 件のとき、出力も必ず ${logs.length} 行のみ。`,
    "- 余計な説明・前置き・番号・マークダウン装飾は一切出力しない。",
    "- 案件名は入力のまま出力する。タグ（空白区切りの語）を削除・追加・言い換えしない。",
    "- 各行のフォーマット（パイプ区切り）:",
    "  [YYYY-MM-DD] HH:MM-HH:MM | 案件名 | 作業内容 | カテゴリコード. 大カテゴリ｜小カテゴリ 絵文字 | 所要：○分",
    "  例: [2026-04-26] 09:50-10:05 | プロジェクトX | 要件定義 | A1. クライアントワーク 実作業 🛠️ | 所要：15分",
  ];

  if (withTypes) {
    systemParts.push(
      "",
      "【案件種別（第2の分類軸）】",
      "- 各行の末尾に ` | 案件種別：コード` を追加する。コードは P1〜P6、判断できない場合は ?、業務カテゴリが A/B 系以外（自社業務・休憩等）の場合は - とする。",
      "- 業務カテゴリとは独立して判断する。クライアント名だけで決めず、作業内容と契約形態から判断する。",
      "- 作業名から種別が判断できない場合は憶測で確定せず ? とする。",
      "  例: [2027-01-05] 09:00-10:00 | 案件A | コーディング | A1. 制作・実装 🛠️ | 所要：60分 | 案件種別：P2",
    );
  }

  if (classificationFlow) {
    systemParts.push("", classificationFlow);
  }

  const system = systemParts.join("\n");

  const typesSection = withTypes ? `\n\n${getProjectTypesPrompt()}` : "";
  const user = `カテゴリ体系:\n${categories}${typesSection}\n\n以下のログを上記ルールに従って整形してください:\n${inputLines}`;

  return { system, user };
}

function applyCustomTemplate(template, logs, categories, withTypes) {
  const inputLines = buildInputLines(logs);

  const filled = template
    .replaceAll("{CATEGORIES}", categories)
    .replaceAll("{PROJECT_TYPES}", withTypes ? getProjectTypesPrompt() : "")
    .replaceAll("{LOGS}", inputLines);

  return {
    system:
      "あなたは業務ログの整理専門AIです。指定されたフォーマットで出力してください。",
    user: filled,
  };
}

async function handleSummarize(options) {
  // 日付解決
  const date = resolveTargetDate(options.date);

  const apiKey = getApiKey();
  if (!apiKey) {
    console.error("エラー: Anthropic APIキーが設定されていません。");
    console.error("  zlog config set api_key YOUR_KEY");
    console.error("  または環境変数 ANTHROPIC_API_KEY を設定してください。");
    process.exit(1);
  }

  const allLogs = readAllLogs(date);
  const todayLogs = allLogs.filter((l) => l.date === date);

  if (todayLogs.length === 0) {
    console.error(`${date} のログが見つかりません。`);
    process.exit(1);
  }

  const incompleteLogs = todayLogs.filter((l) => !l.endTime);
  const completedLogs = todayLogs.filter((l) => l.endTime);

  if (incompleteLogs.length > 0) {
    console.warn("⚠️  未終了のタスクがあります（スキップ）:");
    incompleteLogs.forEach((l) =>
      console.warn(`   ${l.startTime}- ${l.project} ${l.task}`),
    );
  }

  if (completedLogs.length === 0) {
    console.error("完了済みのログがありません。");
    process.exit(1);
  }

  const categories = getCategories();
  const withTypes = isEnabledFor(date);
  const customTemplate = getPromptTemplate();
  const { system, user } = customTemplate
    ? applyCustomTemplate(customTemplate, completedLogs, categories, withTypes)
    : buildPrompt(completedLogs, categories, withTypes);

  const model = getModel();
  console.log(`AI処理中... (${model})`);

  const client = new Anthropic({ apiKey });
  let response;
  try {
    response = await client.messages.create({
      model,
      max_tokens: 2048,
      system,
      messages: [{ role: "user", content: user }],
    });
  } catch (err) {
    console.error("エラー: Anthropic API呼び出しに失敗しました。");
    console.error(err.message);
    process.exit(1);
  }

  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock) {
    console.error("エラー: AIからテキスト応答が得られませんでした。");
    process.exit(1);
  }
  const rawOutput = textBlock.text.trim();
  // 案件種別はコード側で確定する（対応表優先・A/B系以外は「-」・不明は「要確認」）。
  // カスタムprompt.mdが案件種別を出力しない場合も同様に補完される。
  const outputLines = applyProjectTypes(
    rawOutput
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
    completedLogs,
  );

  if (outputLines.length !== completedLogs.length) {
    console.warn(
      `⚠️  AIの出力行数（${outputLines.length}）が入力件数（${completedLogs.length}）と一致しません。`,
    );
  }

  appendToArchive(date, outputLines);

  const section = readArchiveSection(date);
  console.log("\n" + section);
}

module.exports = { handleSummarize };
