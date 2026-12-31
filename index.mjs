// Magpie 插件入口：Meoo 秒悟（创作 Agent）。
// 协议细节来自 agnetmax/meoo-agent2api（AGPL-3.0-only）与官方 CLI 的实测行为。
import { PROVIDER_ID, PROVIDER_NAME, baseUrl } from "./src/constants.mjs";
import {
  NPM,
  catalogToModels,
  fallbackListing,
  parseCapabilities,
  staticModels,
} from "./src/catalog.mjs";
import { apiKeyMethod, cookieMethod, deviceMethod, snapshotOf } from "./src/auth.mjs";
import { ConversationStore } from "./src/agent.mjs";
import { handleChatRequest } from "./src/chat.mjs";
import { getCapabilities } from "./src/meoo.mjs";
import { fetchUsage } from "./src/usage.mjs";
import { claimDailyLogin } from "./src/checkin.mjs";
import { jsonResponse } from "./src/util.mjs";

function chatPath(url) {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return "";
  }
}

export const MeooAgentPlugin = async ({ client } = {}) => {
  // 进程内会话表：Magpie 的 sessionID → Meoo conversation_id（首轮折叠历史，后续只发最新 user 消息）
  const store = new ConversationStore();

  return {
    // 供应商与未登录时的静态模型表（否则插件页会显示 0 models）
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: `${baseUrl()}/open/v1`,
        models: staticModels(),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 2,
      methods: [cookieMethod(), deviceMethod(), apiKeyMethod()],

      // 每个账号的请求通道：只翻译 /chat/completions，其余路径直接给出可读错误
      async loader(getAuth) {
        return {
          baseURL: `${baseUrl()}/open/v1`,
          // 占位 key：AI SDK 只把它写进 Authorization 头发给我们自己的 fetch，不会转发给 Meoo
          apiKey: "meoo-agent",
          headers: {},
          async fetch(input, init) {
            const url = typeof input === "string" ? input : String(input?.url ?? "");
            const method = String(init?.method || "POST").toUpperCase();
            if (method === "POST" && chatPath(url).endsWith("/chat/completions")) {
              return handleChatRequest({ init, getAuth, store, client });
            }
            return jsonResponse(
              {
                error: {
                  message: `meoo-agent 插件只提供 Agent 对话（POST …/chat/completions），收到的是 ${method} ${chatPath(url) || url}`,
                  type: "invalid_request_error",
                  code: "meoo_unsupported_route",
                },
              },
              404,
            );
          },
        };
      },

      // 账号积分（钱包型窗口：只显示余额，不参与按占比路由）
      async usage(getAuth) {
        const snapshot = snapshotOf(await getAuth());
        if (!snapshot) return { error: "Meoo 账号未登录，请重新登录", windows: [] };
        try {
          return await fetchUsage({ apiKey: snapshot.apiKey, name: snapshot.name });
        } catch (e) {
          if (e?.signIn === "expired") throw e;
          return {
            error: `读取 Meoo 积分失败：${String(e?.message || e).slice(0, 200)}`,
            windows: [],
          };
        }
      },

      // 每日登录积分（北京日由 Magpie 调度；没有网页 Cookie 的账号只能只读核对）
      async checkin(getAuth) {
        const snapshot = snapshotOf(await getAuth());
        if (!snapshot) return { outcome: "failed", message: "Meoo 账号未登录，请重新登录" };
        try {
          return await claimDailyLogin({ snapshot, apiKey: snapshot.apiKey });
        } catch (e) {
          if (e?.signIn === "expired") throw e;
          return { outcome: "failed", message: String(e?.message || e).slice(0, 300) };
        }
      },
    },

    // 每个账号的模型列表：GET /open/v1/agent/capabilities，按 availability 过滤并展开 speed_tiers
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const base = provider?.models || staticModels();
        const snapshot = snapshotOf(auth);
        if (!snapshot) return base;
        try {
          const data = await getCapabilities(snapshot.apiKey);
          const catalog = parseCapabilities(data);
          if (!catalog.models.length) {
            return fallbackListing(base, "Meoo 当前没有可用的 Agent 模型（模型目录里都是不可用状态）");
          }
          return catalogToModels(catalog);
        } catch (e) {
          if (e?.signIn === "expired") {
            throw Object.assign(new Error(e.message || "Meoo 登录已失效，请重新登录 meoo-agent"), {
              signIn: "expired",
            });
          }
          return fallbackListing(base, `读取 Meoo 模型目录失败：${String(e?.message || e).slice(0, 160)}`);
        }
      },
    },

    // 把 Magpie 会话 id 带给 loader.fetch，用来续接 Meoo conversation_id
    "chat.headers": async (input, output) => {
      if (input?.model?.providerID !== PROVIDER_ID) return;
      if (!input?.sessionID) return;
      output.headers ??= {};
      output.headers["x-meoo-session"] = String(input.sessionID);
    },
  };
};

// 测试 / 脚本用：导出对象不会被当成插件函数
export const _internal = {
  PROVIDER_ID,
  chatPath,
  handleChatRequest,
  snapshotOf,
  parseCapabilities,
  catalogToModels,
  fallbackListing,
  staticModels,
  fetchUsage,
  claimDailyLogin,
};
