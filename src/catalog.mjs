// Agent 模型目录：全局 GET /open/v1/agent/capabilities → Magpie 模型表。
// - 只保留 availability=available 的模型（旧响应没有该字段时全部保留）
// - speed_tiers 展开成 Magpie 模型 variants（fast / standard / deep）
import { PROVIDER_ID, SPEED_TIERS, TIER_LABEL, baseUrl } from "./constants.mjs";

export const NPM = "@ai-sdk/openai-compatible";

/** capabilities 拿不到时的兜底清单（仅用于登录前 / 上游失败时占位）。 */
export const FALLBACK_MODELS = [
  { id: "auto", name: "Auto（自动选择）" },
  { id: "qwen3.8-flash", name: "Qwen 3.8 Flash" },
  { id: "qwen3.8-max", name: "Qwen 3.8 Max" },
  { id: "qwen3.7-max", name: "Qwen 3.7 Max" },
  { id: "qwen3.7-plus", name: "Qwen 3.7 Plus" },
  { id: "DeepSeek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro" },
  { id: "moonshot/kimi-k3", name: "Kimi K3" },
  { id: "bigmodel/glm-5.3", name: "GLM-5.3" },
];

export function defaultTiers() {
  return SPEED_TIERS.map((id) => ({ id, name: TIER_LABEL[id] || id }));
}

export function variantsOf(tiers = defaultTiers()) {
  const out = {};
  for (const t of tiers) out[t.id] = { name: t.name };
  return out;
}

function cleanId(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 200 || /[\u0000-\u001f]/.test(s)) return "";
  return s;
}

function modelAvailable(row) {
  const availability = String(row?.availability ?? "").trim();
  return !availability || availability.toLowerCase() === "available";
}

/**
 * 解析 capabilities 响应。
 * 返回 { models:[{id,name}], tiers:[{id,name}], defaultModel, defaultTier }；无法识别时抛错。
 */
export function parseCapabilities(data) {
  const root =
    data && Array.isArray(data.models)
      ? data
      : data?.data && Array.isArray(data.data.models)
        ? data.data
        : null;
  if (!root) throw new Error("Meoo Agent 能力响应缺少 models 数组");

  const tiers = [];
  for (const row of Array.isArray(root.speed_tiers) ? root.speed_tiers : []) {
    const id = cleanId(row?.id);
    if (!id || id.length > 32 || tiers.some((t) => t.id === id)) continue;
    const name = String(row?.name ?? "").trim() || TIER_LABEL[id] || id;
    tiers.push({ id, name: name.slice(0, 40) });
    if (tiers.length >= 8) break;
  }
  if (!tiers.length) tiers.push(...defaultTiers());

  const models = [];
  const seen = new Set();
  for (const row of root.models) {
    if (!modelAvailable(row)) continue;
    const id = cleanId(row?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(row?.name ?? "").trim().slice(0, 100) || id;
    models.push({ id, name });
  }

  return {
    models,
    tiers,
    defaultModel: String(root?.defaults?.model ?? "").trim(),
    defaultTier: String(root?.defaults?.speed_tier ?? "standard").trim(),
  };
}

/** 供 provider.models 返回的模型条目（OpenCode Model 形状）。 */
export function toMagpieModel(model, tiers, { isDefault = false } = {}) {
  const api = `${baseUrl()}/open/v1`;
  return {
    id: model.id,
    providerID: PROVIDER_ID,
    name: model.name || model.id,
    api: { id: model.id, url: api, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    release_date: "",
    variants: variantsOf(tiers),
    ...(isDefault ? { default: true } : {}),
    capabilities: {
      temperature: false, // Meoo 协议不接收 temperature
      reasoning: true, // 开启后 Magpie 才会展示 variants（快速/标准/深度）
      attachment: false,
      toolcall: false, // Meoo Agent 协议没有 tools / function calling
      interleaved: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
  };
}

/** 把解析结果转成 provider.models 需要的「以 id 为键」的表。 */
export function catalogToModels(catalog) {
  const out = {};
  const tiers = catalog.tiers?.length ? catalog.tiers : defaultTiers();
  const ids = new Set(catalog.models.map((m) => m.id));
  let defaultId = catalog.defaultModel;
  if (!defaultId || !ids.has(defaultId)) {
    const inTier = catalog.models[0]?.id || "";
    defaultId = inTier;
  }
  for (const m of catalog.models) {
    out[m.id] = toMagpieModel(m, tiers, { isDefault: m.id === defaultId });
  }
  return out;
}

/** provider.models 失败时的兜底（保留原列表并打上 fellBack 标记）。 */
export function fallbackListing(providerModels, why = "") {
  const list = { ...(providerModels || staticModels()) };
  list[Symbol.for("magpie.fellBack")] = true;
  if (why) list[Symbol.for("magpie.fellBackWhy")] = why;
  return list;
}

/** config 钩子的静态模型表（未登录时也必须有内容，否则显示 0 models）。 */
export function staticModels() {
  const tiers = defaultTiers();
  const out = {};
  for (const m of FALLBACK_MODELS) {
    out[m.id] = {
      id: m.id,
      name: m.name,
      tool_call: false,
      attachment: false,
      reasoning: true,
      temperature: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 0, output: 0 },
      variants: variantsOf(tiers),
    };
  }
  return out;
}
