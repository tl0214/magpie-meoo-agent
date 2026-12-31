// Meoo 上游访问层：请求指纹、错误归类、网页会话、设备授权、控制面接口。
import {
  baseUrl,
  CLI_VERSION,
  IDENTITY_PATH,
  PROJECTS_PATH,
  POINTS_PATH,
  ENTITLEMENT_PATH,
  CAPABILITIES_PATH,
  WEB_ME_PATH,
  WEB_ENTITLEMENT_INIT_PATH,
  DEVICE_SESSION_PATH,
  DEVICE_APPROVE_PATH,
  WEB_UA,
  WEB_REFERER,
  REQUIRED_COOKIES,
  encodeSegment,
} from "./constants.mjs";
import {
  uuid,
  cleanText,
  envelopeData,
  errorCode,
  errorText,
  pickScalar,
  pickText,
  num,
  sleep,
  withTimeout,
} from "./util.mjs";

export class MeooError extends Error {
  constructor(message, { status, code, upstreamCode, signIn } = {}) {
    super(message);
    this.name = "MeooError";
    this.status = Number.isInteger(status) ? status : undefined;
    this.code = code || undefined;
    this.upstreamCode = upstreamCode || undefined;
    if (signIn) this.signIn = signIn;
  }
}

export function isSuccess(reply) {
  return (
    reply.status >= 200 &&
    reply.status < 300 &&
    !(reply.body && typeof reply.body === "object" && reply.body.success === false)
  );
}

/** 失败回包 → MeooError（保留 HTTP 状态码；401 带 signIn=expired）。 */
export function apiError(reply, action) {
  const upstream = errorCode(reply.body);
  const detail = errorText(reply.body, reply.raw);
  const status = reply.status >= 400 && reply.status < 600 ? reply.status : 502;
  const projectFrozen =
    status === 403 && (upstream.toLowerCase() === "project_frozen" || detail.includes("冻结"));
  const scopeLimited =
    status === 403 &&
    (detail.toLowerCase().includes("scope") || upstream.toLowerCase().includes("scope"));
  const authLike =
    status === 401 ||
    ["NEED_LOGIN", "LOGIN_INVALID", "LOGIN_REQUIRED", "TOKEN_INVALID", "UNAUTHORIZED"].includes(upstream);
  let message;
  if (projectFrozen) {
    message = `Meoo ${action}失败：${detail}。当前 Meoo 应用处于冻结状态，请打开 https://meoo.com 工作台解冻该应用后再试（不是 API Key 或协议问题）`;
  } else if (scopeLimited) {
    message = `Meoo ${action}失败：当前登录凭据的授权范围不足（${detail}）。Agent 对话与模型目录需要 agent.run / agent.read 权限；请重新用「网页 Cookie 登录」登录，或到 meoo.com → 设置 → API 密钥 创建包含 agent.run、agent.read 的 API Key`;
  } else if (authLike) {
    message = `Meoo 登录凭据无效或已过期（${action}）：请重新用「网页 Cookie 登录 / 设备授权登录」，或到 meoo.com → 设置 → API 密钥 重新生成后更新账号`;
  } else if (status === 429) {
    message = detail
      ? `Meoo ${action}被限流（HTTP 429）：${detail}`
      : `Meoo ${action}被限流（HTTP 429），请稍后重试`;
  } else if (!detail) {
    message = `Meoo ${action}失败（HTTP ${status}）`;
  } else {
    message = `Meoo ${action}失败（HTTP ${status}）：${detail}`;
  }
  const code = projectFrozen
    ? "meoo_project_frozen"
    : status === 401
      ? "meoo_auth"
      : status === 403
        ? "meoo_forbidden"
        : status === 429
          ? "meoo_rate_limited"
          : "meoo_upstream";
  return new MeooError(message, {
    status,
    code,
    upstreamCode: upstream || undefined,
    signIn: authLike ? "expired" : undefined,
  });
}

/** 官方 CLI 同款请求头（含随机 X-Meoo-Request-Id）。 */
export function cliHeaders(apiKey, project = "", acceptSse = false) {
  const headers = {
    "Content-Type": "application/json",
    "X-Meoo-Client": "cli",
    "X-Meoo-CLI-Version": CLI_VERSION,
    "X-Meoo-Request-Id": `cli_req_${uuid()}`,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (project) headers["OneDay-App-Id"] = project;
  if (acceptSse) headers.Accept = "text/event-stream";
  return headers;
}

export function webHeaders(cookie = "") {
  const headers = {
    accept: "application/json",
    referer: WEB_REFERER,
    "user-agent": WEB_UA,
  };
  if (cookie) headers.cookie = cookie;
  return headers;
}

async function readReply(response, limit = 4 * 1024 * 1024) {
  const status = response.status;
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    raw = "";
  }
  if (raw.length > limit) raw = raw.slice(0, limit);
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  return { status, body, raw };
}

/** 发一次控制面 / OpenAPI 请求并读完回包（不按状态码抛错）。 */
export async function apiRequest({
  apiKey = "",
  project = "",
  method = "GET",
  path,
  body,
  extraHeaders = {},
  timeoutMs = 30_000,
  signal,
}) {
  const headers = { ...cliHeaders(apiKey, project, false), ...extraHeaders };
  let payload;
  if (body !== undefined && body !== null) payload = JSON.stringify(body);
  else delete headers["Content-Type"];
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    headers,
    body: payload,
    signal: withTimeout(signal, timeoutMs),
  });
  return readReply(response);
}

/** 成功返回拆包后的 data；失败抛 MeooError。 */
export async function apiData({
  apiKey = "",
  project = "",
  method = "GET",
  path,
  body,
  action = "请求 Meoo",
  timeoutMs = 30_000,
  signal,
}) {
  const reply = await apiRequest({ apiKey, project, method, path, body, timeoutMs, signal });
  if (!isSuccess(reply)) throw apiError(reply, action);
  return envelopeData(reply.body);
}

// ── 网页会话（Cookie） ─────────────────────────────────────────

export async function webGet(path, cookie, timeoutMs = 15_000, signal) {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: "GET",
    headers: webHeaders(cookie),
    signal: withTimeout(signal, timeoutMs),
  });
  return readReply(response, 2 * 1024 * 1024);
}

export function webNeedLogin(status, body) {
  if (status === 401 || status === 403) return true;
  if (body && typeof body === "object" && body.data?.need_login === true) return true;
  return ["NEED_LOGIN", "LOGIN_INVALID", "LOGIN_REQUIRED", "NOT_LOGIN", "UNAUTHORIZED"].includes(
    errorCode(body),
  );
}

/** 校验网页 Cookie → {userId, name, tenantId}。 */
export async function verifyWebCookie(cookie, signal) {
  const reply = await webGet(WEB_ME_PATH, cookie, 15_000, signal);
  if (webNeedLogin(reply.status, reply.body)) {
    throw new MeooError(
      "Meoo 网页登录 Cookie 无效或已过期（NEED_LOGIN）：请在浏览器重新登录 meoo.com 后复制最新的整行 Cookie（需含 oneday_sid 与 login_oneday_ticket）",
      { status: 400, code: "meoo_cookie_invalid" },
    );
  }
  if (!isSuccess(reply)) {
    const detail = errorText(reply.body, reply.raw);
    throw new MeooError(`网页 Cookie 校验失败：${detail || `HTTP ${reply.status}`}`, {
      status: 400,
      code: "meoo_cookie_invalid",
    });
  }
  const data = envelopeData(reply.body) || {};
  const userId = pickScalar(data, ["user_id", "userId", "uid", "open_id", "id"]);
  const name = pickText(data, ["username", "name", "nickname"]);
  let tenantId = "";
  if (data.tenant && typeof data.tenant === "object") {
    tenantId = pickScalar(data.tenant, ["id", "tenant_id", "tenantId"]);
  }
  if (!tenantId) tenantId = pickScalar(data, ["tenant_id", "tenantId"]);
  if (
    tenantId === "0" ||
    tenantId.length > 64 ||
    !/^[A-Za-z0-9_-]+$/.test(tenantId)
  ) {
    tenantId = "";
  }
  return { userId, name, tenantId };
}

/** 规整整行 Cookie：去掉 "Cookie:" 前缀、外层引号，只保留 name=value。 */
export function normalizeCookie(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/^cookie\s*:\s*/i, "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  // 若用户贴的是多行请求头，只取其中 Cookie 行
  if (s.includes("\n")) {
    const line = s.split(/\r?\n/).find((l) => /^\s*cookie\s*:/i.test(l));
    if (line) s = line.replace(/^\s*cookie\s*:\s*/i, "").trim();
  }
  const pairs = [];
  for (const part of s.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || !value) continue;
    pairs.push(`${name}=${value}`);
  }
  return pairs.join("; ");
}

export function hasRequiredCookies(cookie) {
  if (!cookie) return false;
  for (const name of REQUIRED_COOKIES) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie);
    if (!m || !m[1].trim()) return false;
  }
  return true;
}

// ── 设备授权（个人 API Key） ───────────────────────────────────

function deviceHeaders(jsonBody) {
  const headers = {
    Accept: "application/json",
    "X-Meoo-Client": "cli",
    "X-Meoo-CLI-Version": CLI_VERSION,
    "X-Meoo-Request-Id": `cli_req_${uuid()}`,
  };
  if (jsonBody) headers["Content-Type"] = "application/json";
  return headers;
}

export async function createDeviceSession({ timeoutMs = 15_000, signal } = {}) {
  const response = await fetch(`${baseUrl()}${DEVICE_SESSION_PATH}`, {
    method: "POST",
    headers: deviceHeaders(true),
    body: "{}",
    signal: withTimeout(signal, timeoutMs),
  });
  const reply = await readReply(response);
  if (!isSuccess(reply)) throw apiError(reply, "创建 Meoo 网页授权会话");
  const data = envelopeData(reply.body) || {};
  const sessionId = pickScalar(data, ["sessionId", "session_id"]);
  if (!sessionId || sessionId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    throw new MeooError("Meoo 网页授权响应缺少有效的 sessionId", {
      status: 502,
      code: "meoo_upstream",
    });
  }
  return sessionId;
}

export async function fetchDeviceStatus(sessionId, { timeoutMs = 15_000, signal } = {}) {
  const response = await fetch(
    `${baseUrl()}${DEVICE_SESSION_PATH}/${encodeSegment(sessionId)}`,
    { method: "GET", headers: deviceHeaders(false), signal: withTimeout(signal, timeoutMs) },
  );
  const reply = await readReply(response);
  if (!isSuccess(reply)) throw apiError(reply, "查询 Meoo 网页授权状态");
  const data = envelopeData(reply.body) || {};
  const status = pickText(data, ["status"]);
  if (!status || status === "pending") return { status: "pending" };
  if (status === "approved") {
    const apiKey = pickText(data, ["apiKey", "api_key"]);
    if (!/^meoo_ak_/.test(apiKey) || apiKey.length > 512) {
      throw new MeooError("Meoo 授权通过但未返回有效的个人 API Key", {
        status: 502,
        code: "meoo_upstream",
      });
    }
    return {
      status: "approved",
      apiKey,
      userId: pickScalar(data, ["userId", "user_id", "uid"]),
      username: pickText(data, ["username", "name", "nickname"]),
    };
  }
  if (status === "denied") return { status: "denied" };
  if (status === "expired") return { status: "expired" };
  throw new MeooError(`Meoo 网页授权返回未知状态：${cleanText(status, 40)}`, {
    status: 502,
    code: "meoo_upstream",
  });
}

/**
 * 轮询设备授权直到 approved。返回 {apiKey,userId,username}；
 * 超时/取消返回 null；denied/expired 抛错。
 */
export async function pollDeviceApproval(
  sessionId,
  { timeoutMs = 10 * 60_000, intervalMs = 2000, signal } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    while (Date.now() < deadline) {
      if (aborted || signal?.aborted) return null;
      const state = await fetchDeviceStatus(sessionId, { signal }).catch((e) => {
        if (aborted || signal?.aborted) return null;
        throw e;
      });
      if (!state) return null;
      if (state.status === "approved") return state;
      if (state.status === "denied") {
        throw new MeooError("Meoo 授权被拒绝，请重新登录", { status: 400, code: "meoo_auth" });
      }
      if (state.status === "expired") {
        throw new MeooError("Meoo 授权会话已过期，请重新登录", { status: 400, code: "meoo_auth" });
      }
      try {
        await sleep(intervalMs, signal);
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * 用网页 Cookie 批准一个新 CLI 授权会话并取回个人 `meoo_ak_` API Key。
 * 与网页 /cli/login 页面的「确认授权」同一条链路。
 */
export async function mintApiKey(cookie, tenantId = "", { signal } = {}) {
  const sessionId = await createDeviceSession({ signal });
  try {
    await approveDeviceSession(sessionId, cookie, tenantId, { signal });
  } catch (e) {
    throw e;
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const state = await fetchDeviceStatus(sessionId, { signal });
    if (state.status === "approved") return state;
    if (state.status === "denied") {
      throw new MeooError("Meoo 批准授权被拒绝，未能创建个人 API Key，请重试", {
        status: 502,
        code: "meoo_upstream",
      });
    }
    if (state.status === "expired") {
      throw new MeooError("Meoo 授权会话已过期，请重试", { status: 502, code: "meoo_upstream" });
    }
    if (attempt < 5) await sleep(400, signal);
  }
  throw new MeooError(
    "Meoo 已批准网页授权，但暂未取回个人 API Key：请稍后重试，或改用「个人 API Key」登录",
    { status: 502, code: "meoo_upstream" },
  );
}

async function approveDeviceSession(sessionId, cookie, tenantId, { signal } = {}) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Cookie: cookie,
    Origin: baseUrl(),
    Referer: `${baseUrl()}/cli/login?session_id=${encodeSegment(sessionId)}`,
    "User-Agent": WEB_UA,
  };
  if (tenantId) headers["X-Tenant-Id"] = tenantId;
  const response = await fetch(`${baseUrl()}${DEVICE_APPROVE_PATH}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      sessionId,
      keyName: "CLI 自动登录",
      keyDescription: "通过浏览器授权自动创建（Magpie 插件网页登录）",
    }),
    signal: withTimeout(signal, 15_000),
  });
  const reply = await readReply(response);
  if (webNeedLogin(reply.status, reply.body)) {
    throw new MeooError(
      "Meoo 网页登录状态已失效（NEED_LOGIN），请重新登录 meoo.com 并复制最新 Cookie",
      { status: 401, code: "meoo_auth", signIn: "expired" },
    );
  }
  if (!isSuccess(reply)) throw apiError(reply, "批准 Meoo CLI 登录");
}

// ── 控制面 ─────────────────────────────────────────────────────

export async function getIdentity(apiKey, { signal } = {}) {
  const data = await apiData({
    apiKey,
    method: "GET",
    path: IDENTITY_PATH,
    action: "读取账号身份",
    timeoutMs: 20_000,
    signal,
  });
  const userId = pickScalar(data, ["user_id", "userId", "uid", "open_id", "id"]);
  if (!userId) {
    throw new MeooError("Meoo 身份接口校验通过但读不到 user_id，可能上游响应形态已变化", {
      status: 502,
      code: "meoo_upstream",
    });
  }
  return {
    userId,
    name: pickText(data, ["name", "nickname", "username"]),
    projectUrlId: pickScalar(data, ["project_url_id", "projectUrlId"]),
  };
}

function normalizeProjectRow(row) {
  if (!row || typeof row !== "object") return null;
  const urlId = pickScalar(row, ["url_id", "urlId", "urlID", "project_url_id", "projectUrlId"]);
  if (!urlId || urlId.length > 200 || /[\u0000-\u001f]/.test(urlId)) return null;
  return {
    urlId,
    name: cleanText(pickText(row, ["name", "title"]), 80),
    status: cleanText(pickText(row, ["status"]), 32),
  };
}

export function isFrozen(project) {
  return String(project?.status ?? "").toLowerCase() === "frozen";
}

export async function listProjects(apiKey, { signal } = {}) {
  const data = await apiData({
    apiKey,
    method: "GET",
    path: `${PROJECTS_PATH}?page_size=50`,
    action: "读取项目列表",
    timeoutMs: 30_000,
    signal,
  });
  let rows;
  if (Array.isArray(data)) rows = data;
  else if (Array.isArray(data?.list)) rows = data.list;
  else if (Array.isArray(data?.items)) rows = data.items;
  else if (Array.isArray(data?.projects)) rows = data.projects;
  else {
    throw new MeooError("Meoo 项目列表响应格式无法识别", { status: 502, code: "meoo_upstream" });
  }
  return rows.map(normalizeProjectRow).filter(Boolean).slice(0, 200);
}

export async function createProject(apiKey, { signal } = {}) {
  const candidates = [
    { name: "AI 服务", type: "create-desktop" },
    { name: "AI 服务" },
    {},
  ];
  let lastError = "";
  for (const body of candidates) {
    try {
      const data = await apiData({
        apiKey,
        method: "POST",
        path: PROJECTS_PATH,
        body,
        action: "自动创建项目",
        timeoutMs: 30_000,
        signal,
      });
      const nested = data?.project && typeof data.project === "object" ? data.project : null;
      let urlId = pickScalar(data, ["url_id", "urlId", "urlID", "project_url_id", "projectUrlId"]);
      if (!urlId && nested) {
        urlId = pickScalar(nested, ["url_id", "urlId", "urlID", "project_url_id", "projectUrlId"]);
      }
      if (urlId && urlId.length <= 200 && !/[\u0000-\u001f]/.test(urlId)) return urlId;
      // 创建成功但没回 urlId：重新列表确认
      const projects = await listProjects(apiKey, { signal }).catch(() => []);
      const found = projects.find((p) => !isFrozen(p) && p.urlId);
      if (found) return found.urlId;
      lastError = "创建响应没有返回项目 urlId";
    } catch (e) {
      if (e instanceof MeooError && [401, 403, 409].includes(e.status)) throw e;
      lastError = e?.message || String(e);
      if (!(e instanceof MeooError) || e.status === undefined) throw e;
    }
  }
  throw new MeooError(
    `当前 API Key 下还没有 Meoo 项目，自动创建项目失败：${lastError}。请先在 meoo.com 创建一个项目后重试`,
    { status: 502, code: "meoo_upstream" },
  );
}

export async function getCapabilities(apiKey, { signal } = {}) {
  return apiData({
    apiKey,
    method: "GET",
    path: CAPABILITIES_PATH,
    action: "读取 Agent 模型目录",
    timeoutMs: 30_000,
    signal,
  });
}

export async function getPoints(apiKey, project = "", { signal } = {}) {
  return apiData({
    apiKey,
    project,
    method: "GET",
    path: POINTS_PATH,
    action: "读取积分账户",
    timeoutMs: 30_000,
    signal,
  });
}

export async function getEntitlement(apiKey, project = "", { signal } = {}) {
  return apiData({
    apiKey,
    project,
    method: "GET",
    path: ENTITLEMENT_PATH,
    action: "核对每日登录权益",
    timeoutMs: 20_000,
    signal,
  });
}

export async function getWebEntitlementInit(cookie, { signal } = {}) {
  const reply = await webGet(WEB_ENTITLEMENT_INIT_PATH, cookie, 20_000, signal);
  if (webNeedLogin(reply.status, reply.body)) {
    return { needLogin: true, reply };
  }
  if (!isSuccess(reply)) {
    return { ok: false, reply, detail: errorText(reply.body, reply.raw) };
  }
  const data = envelopeData(reply.body) || {};
  return { ok: true, data, reply };
}

/** 解析项目输入：允许粘贴 meoo.com/chat/<urlId> 链接。 */
export function cleanProjectInput(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const segments = u.pathname.split("/").filter(Boolean);
      s = segments.length ? decodeURIComponent(segments[segments.length - 1]) : "";
    } catch {
      throw new MeooError("项目 urlId 链接无法解析", { status: 400, code: "meoo_bad_request" });
    }
  }
  s = s.trim();
  if (!s) return "";
  if (s.length > 200 || /[\s\u0000-\u001f/?#]/.test(s)) {
    throw new MeooError("项目 urlId 只能是不含空格/斜杠的短标识（例如 my-app）", {
      status: 400,
      code: "meoo_bad_request",
    });
  }
  return s;
}
