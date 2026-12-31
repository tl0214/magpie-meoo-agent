// Meoo（秒悟）上游常量与地址。
// 协议事实来自 agnetmax/meoo-agent2api（AGPL-3.0-only）的实测实现。

export const PROVIDER_ID = "meoo-agent";
export const PROVIDER_NAME = "Meoo 秒悟（创作 Agent）";

/** 官方 CLI（@aliyun-meoo/cli）版本，原样放进 X-Meoo-CLI-Version。 */
export const CLI_VERSION = "0.5.9";

/** 网页端 Chromium 指纹（与 meoo.com 网页请求一致）。 */
export const WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
export const WEB_REFERER = "https://meoo.com/";

/** 上游站点源；MEOO_BASE 仅用于本地 mock / 测试。 */
export function baseUrl() {
  const raw = String(process.env.MEOO_BASE || "").trim().replace(/\/+$/, "");
  return raw || "https://meoo.com";
}

export function agentTimeoutMs() {
  const n = Number(process.env.MEOO_AGENT_TIMEOUT_MS || 0);
  return Number.isFinite(n) && n >= 5_000 ? n : 10 * 60 * 1000;
}

export function autoAnswerText() {
  const raw = process.env.MEOO_AUTO_ANSWER;
  if (raw !== undefined) return raw; // 显式置空 = 遇到交互直接报错
  return "请按你的最佳判断继续";
}

/** 单轮消息字符上限（可用 MEOO_MAX_MESSAGE_CHARS 调整；超长会自动压缩而不是报错）。 */
export function maxMessageChars() {
  const n = Number(process.env.MEOO_MAX_MESSAGE_CHARS || 0);
  return Number.isFinite(n) && n >= 2_000 ? Math.floor(n) : 100_000;
}

// ── 控制面（cli-compat） ────────────────────────────────────────
export const IDENTITY_PATH = "/open/v1/cli-compat/account/identity";
export const PROJECTS_PATH = "/open/v1/cli-compat/projects";
export const POINTS_PATH = "/open/v1/cli-compat/account/points";
export const ENTITLEMENT_PATH = "/open/v1/cli-compat/account/entitlement";

// ── OpenAPI（Agent） ────────────────────────────────────────────
export const CAPABILITIES_PATH = "/open/v1/agent/capabilities";
export const runsPath = (project) =>
  `/open/v1/projects/${encodeSegment(project)}/agent/runs`;
export const runEventsPath = (project, runId) =>
  `/open/v1/projects/${encodeSegment(project)}/agent/runs/${encodeSegment(runId)}/events`;
export const runCancelPath = (project, runId) =>
  `/open/v1/projects/${encodeSegment(project)}/agent/runs/${encodeSegment(runId)}/cancellations`;
export const currentRunPath = (project) =>
  `/open/v1/projects/${encodeSegment(project)}/agent/runs/current`;
export const actionResponsesPath = (project) =>
  `/open/v1/projects/${encodeSegment(project)}/agent/action-responses`;

// ── 网页会话 / 设备授权 ─────────────────────────────────────────
export const WEB_ME_PATH = "/api/v1/user/me";
export const WEB_ENTITLEMENT_INIT_PATH = "/api/mc/entitlement/init";
export const DEVICE_SESSION_PATH = "/api/v1/cli/auth/session";
export const DEVICE_APPROVE_PATH = "/api/v1/cli/auth/approve";

export const REQUIRED_COOKIES = ["oneday_sid", "login_oneday_ticket"];

export const SPEED_TIERS = ["fast", "standard", "deep"];
export const TIER_LABEL = { fast: "快速", standard: "标准", deep: "深度" };

export function encodeSegment(raw) {
  return encodeURIComponent(String(raw ?? ""));
}
