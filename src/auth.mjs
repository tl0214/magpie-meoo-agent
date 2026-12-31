// 登录方式（Magpie auth.methods）：
// 1) 设备授权登录（浏览器确认，拿不到网页 Cookie → 不能签到）
// 2) 网页 Cookie 登录（推荐：验证 Cookie → 自动签出个人 AK，含每日签到）
// 3) 个人 API Key（可附加网页 Cookie / 项目 urlId）
import { PROVIDER_ID, PROVIDER_NAME, baseUrl } from "./constants.mjs";
import {
  MeooError,
  cleanProjectInput,
  createDeviceSession,
  getIdentity,
  hasRequiredCookies,
  mintApiKey,
  normalizeCookie,
  pollDeviceApproval,
  verifyWebCookie,
} from "./meoo.mjs";
import { resolveForLogin } from "./projects.mjs";
import { cleanText, tail } from "./util.mjs";

/** 从 Magpie 的 auth 记录里取出 Meoo 快照（兼容 oauth 的 access 快照与 api 的 metadata）。 */
export function snapshotOf(auth) {
  if (!auth || typeof auth !== "object") return null;
  if (auth.type === "oauth") {
    const raw = typeof auth.access === "string" ? auth.access.trim() : "";
    if (!raw.startsWith("{")) return null;
    let snap;
    try {
      snap = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!snap || typeof snap !== "object") return null;
    const apiKey = String(snap.apiKey ?? "").trim();
    if (!apiKey) return null;
    return {
      apiKey,
      userId: String(snap.userId ?? auth.uid ?? "").trim(),
      name: String(snap.name ?? auth.accountId ?? "").trim(),
      projectUrlId: String(snap.projectUrlId ?? "").trim(),
      cookie: String(snap.cookie ?? "").trim(),
    };
  }
  if (auth.type === "api") {
    const apiKey = String(auth.key ?? "").trim();
    if (!apiKey) return null;
    const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
    return {
      apiKey,
      userId: String(meta.userId ?? "").trim(),
      name: String(meta.name ?? "").trim(),
      projectUrlId: String(meta.projectUrlId ?? "").trim(),
      cookie: String(meta.cookie ?? "").trim(),
    };
  }
  return null;
}

export function snapshotToAuthResult(snapshot) {
  return {
    type: "success",
    refresh: "",
    access: JSON.stringify(snapshot),
    expires: 0, // 静态 API Key，不做刷新；失效靠上游 401
    accountId: snapshot.name || `Meoo ${tail(snapshot.apiKey)}`,
    uid: snapshot.userId || "",
  };
}

/** Magpie 的 oauth 流程要求 authorize 返回 url + callback；这里把已完成的登录立即交回。 */
function immediateFlow(result) {
  return {
    url: `${baseUrl()}/`,
    opened: true, // 插件自己已完成登录，不要宿主再开浏览器
    instructions: "正在完成 Meoo 登录…",
    method: "auto",
    async callback() {
      return result;
    },
  };
}

function failed(error) {
  const message = String(error?.message || error || "登录失败");
  return { type: "failed", error: Array.from(message).slice(0, 500).join("") };
}

function validateApiKey(raw) {
  let key = String(raw ?? "").trim();
  if (key.toLowerCase().startsWith("bearer ")) key = key.slice(7).trim();
  if (/^meoo_project_service/.test(key)) {
    throw new MeooError(
      "这是项目服务 AK，不是个人 API Key；请到 meoo.com → 设置 → API 密钥 复制 meoo_ak_ 开头的那串",
      { status: 400, code: "meoo_bad_request" },
    );
  }
  if (!/^meoo_ak_/.test(key)) {
    throw new MeooError("Meoo API Key 应以 meoo_ak_ 开头，请到 meoo.com → 设置 → API 密钥 复制", {
      status: 400,
      code: "meoo_bad_request",
    });
  }
  if (key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new MeooError("Meoo API Key 格式无效", { status: 400, code: "meoo_bad_request" });
  }
  return key;
}

/**
 * 完成一次登录：校验 API Key 身份 → （可选）校验网页 Cookie 并绑定 → 解析项目 → 生成账号快照。
 */
export async function finishLogin({
  apiKey: rawKey,
  cookie: rawCookie = "",
  explicitProject = "",
  fallbackName = "",
  signal,
}) {
  const apiKey = validateApiKey(rawKey);
  const cookie = rawCookie ? normalizeCookie(rawCookie) : "";
  if (cookie && !hasRequiredCookies(cookie)) {
    throw new MeooError("网页 Cookie 缺少必要字段：需同时包含 oneday_sid 与 login_oneday_ticket", {
      status: 400,
      code: "meoo_bad_request",
    });
  }
  const ident = await getIdentity(apiKey, { signal });

  let web = null;
  if (cookie) {
    web = await verifyWebCookie(cookie, signal);
    if (web.userId && web.userId !== ident.userId) {
      throw new MeooError(
        `网页 Cookie 属于另一个账号（uid: ${web.userId}），与 API Key 账号（uid: ${ident.userId}）不一致，无法绑定`,
        { status: 400, code: "meoo_bad_request" },
      );
    }
  }

  const projectUrlId = await resolveForLogin(apiKey, {
    explicit: explicitProject,
    identityProject: ident.projectUrlId,
    signal,
  });

  let name = cleanText(ident.name || web?.name || fallbackName || "", 80);
  if (!name) name = `Meoo ${tail(apiKey)}`;

  const snapshot = { v: 1, apiKey, userId: ident.userId, name, projectUrlId };
  if (cookie) snapshot.cookie = cookie;
  return snapshotToAuthResult(snapshot);
}

/** 设备授权登录（浏览器确认；不产生网页 Cookie）。 */
export function deviceMethod() {
  return {
    type: "oauth",
    label: "设备授权登录（浏览器确认，不含签到）",
    async authorize() {
      try {
        const sessionId = await createDeviceSession();
        return {
          url: `${baseUrl()}/cli/login?session_id=${encodeURIComponent(sessionId)}`,
          method: "auto",
          opened: false,
          instructions:
            "在浏览器里登录 Meoo 并确认授权，本窗口会自动完成登录。提示：设备授权拿不到网页 Cookie，每日签到需要再「网页 Cookie 登录」一次。",
          async callback(_code, { signal } = {}) {
            try {
              const state = await pollDeviceApproval(sessionId, { signal });
              if (!state) return failed("登录超时或已取消");
              return await finishLogin({
                apiKey: state.apiKey,
                fallbackName: state.username,
                signal,
              });
            } catch (e) {
              return failed(e);
            }
          },
        };
      } catch (e) {
        return failed(e);
      }
    },
  };
}

/** 网页 Cookie 登录（推荐）：验证 Cookie → 自动签出个人 API Key → 同时获得签到凭据。 */
export function cookieMethod() {
  return {
    type: "oauth",
    label: "网页 Cookie 登录（推荐，含每日签到）",
    prompts: [
      {
        type: "password",
        key: "cookie",
        message:
          "粘贴 meoo.com 的整行 Cookie（需含 oneday_sid 与 login_oneday_ticket；F12 → Network → 任意 meoo.com 请求 → Request Headers 的 Cookie）",
        placeholder: "oneday_sid=…; login_oneday_ticket=…",
      },
      {
        type: "text",
        key: "projectUrlId",
        message: "项目 urlId（可选；多项目时指定，直接回车跳过）",
        placeholder: "my-app",
      },
    ],
    async authorize(inputs) {
      const cookie = normalizeCookie(inputs?.cookie || "");
      if (!cookie) return failed("没有输入 Cookie");
      if (!hasRequiredCookies(cookie)) {
        return failed("Cookie 缺少 oneday_sid 或 login_oneday_ticket，请从 meoo.com 的请求头复制整行 Cookie");
      }
      if (cookie.length > 16_384) return failed("Cookie 过长");
      try {
        const explicitProject = cleanProjectInput(inputs?.projectUrlId || "");
        const web = await verifyWebCookie(cookie);
        const state = await mintApiKey(cookie, web.tenantId);
        return immediateFlow(
          await finishLogin({
            apiKey: state.apiKey,
            cookie,
            explicitProject,
            fallbackName: web.name || state.username,
          }),
        );
      } catch (e) {
        return failed(e);
      }
    },
  };
}

/** 个人 API Key 登录（可附加网页 Cookie 与项目 urlId）。 */
export function apiKeyMethod() {
  return {
    type: "oauth",
    label: "个人 API Key（meoo_ak_）",
    prompts: [
      {
        type: "password",
        key: "apiKey",
        message: "Meoo 个人 API Key（meoo.com → 设置 → API 密钥，meoo_ak_ 开头）",
        placeholder: "meoo_ak_…",
      },
      {
        type: "password",
        key: "cookie",
        message: "网页 Cookie（可选，仅每日签到需要；直接回车跳过）",
        placeholder: "oneday_sid=…; login_oneday_ticket=…",
      },
      {
        type: "text",
        key: "projectUrlId",
        message: "项目 urlId（可选；多项目时指定，直接回车跳过）",
        placeholder: "my-app",
      },
    ],
    async authorize(inputs) {
      let apiKey = String(inputs?.apiKey || "").trim();
      if (!apiKey) return failed("没有输入 API Key");
      const cookieRaw = String(inputs?.cookie || "").trim();
      let cookie = "";
      if (cookieRaw) {
        cookie = normalizeCookie(cookieRaw);
        if (!hasRequiredCookies(cookie)) {
          return failed("Cookie 缺少 oneday_sid 或 login_oneday_ticket，可留空或粘贴 meoo.com 的整行 Cookie");
        }
      }
      try {
        const explicitProject = cleanProjectInput(inputs?.projectUrlId || "");
        return immediateFlow(await finishLogin({ apiKey, cookie, explicitProject }));
      } catch (e) {
        return failed(e);
      }
    },
  };
}

export { PROVIDER_ID, PROVIDER_NAME };
