// OpenAI Chat Completions 翻译层：
// Magpie 网关把 agent 的请求转成 /chat/completions 交给 loader.fetch，
// 这里改写成 Meoo Agent Run（启动 Run → 订阅 SSE），再把结果还原成
// OpenAI 的 JSON 响应或 chat.completion.chunk 流。
import { PROVIDER_ID } from "./constants.mjs";
import { snapshotOf } from "./auth.mjs";
import { cancelRun, driveRun, startAgentRun } from "./agent.mjs";
import { resolveForChat } from "./projects.mjs";
import { MeooError } from "./meoo.mjs";
import { headerOf, jsonResponse, uuid } from "./util.mjs";

// ── 请求解析 ──────────────────────────────────────────────────

/** 解析 init.body（JSON 字符串或字节）。返回对象或 null。 */
export function parseRequestBody(raw) {
  if (raw == null) return null;
  try {
    if (typeof raw === "string") {
      const s = raw.trim();
      return s ? JSON.parse(s) : null;
    }
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
      const text = new TextDecoder().decode(raw);
      const s = text.trim();
      return s ? JSON.parse(s) : null;
    }
    if (ArrayBuffer.isView(raw)) {
      const text = new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      const s = text.trim();
      return s ? JSON.parse(s) : null;
    }
  } catch {
    return null;
  }
  return null;
}

function openAiError(status, message, type, code, headers = {}) {
  return jsonResponse(
    {
      error: {
        message: String(message ?? "未知错误"),
        type: type || "api_error",
        ...(code ? { code } : {}),
      },
    },
    status,
    headers,
  );
}

/** 把插件内部 / 上游错误映射成 OpenAI 风格的 HTTP 错误（401 带登录失效标记）。 */
export function errorToResponse(error) {
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return openAiError(499, "请求已取消", "invalid_request_error", "aborted");
  }
  if (error instanceof MeooError) {
    const headers = {};
    if (error.signIn === "expired") headers["X-Magpie-Sign-In"] = "expired";
    let status = Number.isInteger(error.status) ? error.status : 502;
    // 不把上游 404 原样透出：网关会把 404 当成「模型不可用」而静默切换，看不到真实原因
    if (status === 404) status = 502;
    let type = "api_error";
    if (status === 400) type = "invalid_request_error";
    else if (status === 401) type = "authentication_error";
    else if (status === 403) type = "permission_error";
    else if (status === 409) type = "conflict_error";
    else if (status === 429) type = "rate_limit_error";
    return openAiError(status, error.message, type, error.code || "", headers);
  }
  const message = String(error?.message || error || "Meoo 插件内部错误");
  const headers = error?.signIn === "expired" ? { "X-Magpie-Sign-In": "expired" } : {};
  return openAiError(error?.signIn === "expired" ? 401 : 502, `Meoo 插件处理请求失败：${message.slice(0, 500)}`, "api_error", "meoo_plugin_error", headers);
}

// ── 响应构造 ──────────────────────────────────────────────────

function completionId() {
  return `chatcmpl-${uuid().replace(/-/g, "").slice(0, 24)}`;
}

function usageObject() {
  // Meoo 按积分计费，返回的 OpenAI token 用量未知；积分消耗不写进 token 字段，避免误导路由与统计。
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function nonStreamingResponse({ model, text }) {
  return jsonResponse({
    id: completionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: typeof text === "string" ? text : "" },
        finish_reason: "stop",
      },
    ],
    usage: usageObject(),
  });
}

function abortWith(signal, fallbackMessage = "请求已取消") {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(fallbackMessage);
  err.name = "AbortError";
  return err;
}

/**
 * 流式响应：返回 text/event-stream，逐块发出 OpenAI chat.completion.chunk。
 * 运行中途出错时发一条 `data: {"error":…}`（HTTP 头已经发出，改不了状态码）。
 */
function streamingResponse({ apiKey, projectId, runId, model, initSignal }) {
  const encoder = new TextEncoder();
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);

  const inner = new AbortController();
  let closed = false;
  let upstreamCanceled = false;
  let cleanup = () => {};

  const cancelUpstreamRun = () => {
    if (upstreamCanceled) return;
    upstreamCanceled = true;
    // 客户端断开 / 请求取消：尽量取消上游 Run，避免它继续跑并占用项目的活动 Run 槽位
    Promise.resolve()
      .then(() => cancelRun(apiKey, projectId, runId))
      .catch(() => {});
  };

  const onOuterAbort = () => {
    if (inner.signal.aborted) return;
    inner.abort(abortWith(initSignal, "请求已取消"));
    cancelUpstreamRun();
  };

  if (initSignal) {
    if (initSignal.aborted) onOuterAbort();
    else initSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const stream = new ReadableStream({
    start(controller) {
      const enqueue = (text) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      const chunk = (payload) => enqueue(`data: ${JSON.stringify(payload)}\n\n`);
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
        cleanup();
      };

      cleanup = () => {
        try {
          initSignal?.removeEventListener?.("abort", onOuterAbort);
        } catch {
          // ignore
        }
      };

      // 首帧：角色
      chunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      });

      driveRun({
        apiKey,
        projectId,
        runId,
        signal: inner.signal,
        onDelta: (text) => {
          if (!text) return;
          chunk({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          });
        },
      }).then(
        () => {
          if (closed) return;
          chunk({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: usageObject(),
          });
          enqueue("data: [DONE]\n\n");
          close();
        },
        (error) => {
          if (closed) return;
          if (inner.signal.aborted) {
            close();
            return;
          }
          const message =
            error instanceof MeooError
              ? error.message
              : `Meoo Agent 运行中断：${String(error?.message || error).slice(0, 300)}`;
          const code = error instanceof MeooError ? error.code || "meoo_run_failed" : "meoo_run_failed";
          chunk({ error: { message, type: "api_error", code } });
          close();
        },
      );
    },
    cancel() {
      closed = true;
      if (!inner.signal.aborted) inner.abort(abortWith(initSignal, "客户端已断开"));
      cancelUpstreamRun();
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

// ── 主入口：一次 /chat/completions 请求 ───────────────────────

/**
 * 处理一次 chat completions 请求。
 * init 为 AI SDK 传给 loader.fetch 的 init（body 是 JSON 字符串，signal 是中断信号）。
 */
export async function handleChatRequest({ init, getAuth, store } = {}) {
  try {
    const signal = init?.signal;
    if (signal?.aborted) {
      return openAiError(499, "请求已取消", "invalid_request_error", "aborted");
    }

    const body = parseRequestBody(init?.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return openAiError(
        400,
        "Meoo 插件收到的请求体不是合法的 OpenAI chat completions JSON",
        "invalid_request_error",
        "meoo_bad_request",
      );
    }

    let auth = null;
    try {
      auth = await getAuth();
    } catch (e) {
      if (e?.signIn === "expired" || e?.status === 401) {
        return openAiError(401, String(e?.message || "Meoo 登录已失效，请重新登录"), "authentication_error", "meoo_auth", {
          "X-Magpie-Sign-In": "expired",
        });
      }
      throw e;
    }
    const snapshot = snapshotOf(auth);
    if (!snapshot) {
      return openAiError(
        401,
        "Meoo 账号没有可用的登录信息（缺少 meoo_ak_ API Key）：请重新登录 meoo-agent",
        "authentication_error",
        "meoo_auth",
        { "X-Magpie-Sign-In": "expired" },
      );
    }

    const apiKey = snapshot.apiKey;
    const wireModel = String(body?.model ?? "").trim();
    const sessionId = headerOf(init?.headers, "x-meoo-session") || "";
    const stream = body?.stream === true;

    // 每次对话前解析当前可用项目（登录时选的项目可能之后被冻结/删除）
    const { projectId } = await resolveForChat({
      apiKey,
      stored: snapshot.projectUrlId,
      signal,
    });

    const started = await startAgentRun({
      apiKey,
      uid: snapshot.userId,
      projectId,
      body,
      wireModel,
      sessionId,
      store,
      signal,
    });

    const actualProject = started.projectId || projectId;
    const modelName =
      wireModel ||
      [started.prepared?.model, started.prepared?.tier].filter(Boolean).join("@") ||
      "meoo-agent";

    if (stream) {
      return streamingResponse({
        apiKey,
        projectId: actualProject,
        runId: started.runId,
        model: modelName,
        initSignal: signal,
      });
    }

    const result = await driveRun({
      apiKey,
      projectId: actualProject,
      runId: started.runId,
      signal,
    });
    return nonStreamingResponse({ model: modelName, text: result.text });
  } catch (error) {
    return errorToResponse(error);
  }
}

export { PROVIDER_ID };
