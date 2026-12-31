// Meoo Agent 对话协议：启动 Run → 订阅具名 SSE → 回复 Action，
// 并把 message.delta / message.snapshot / run.usage 翻译成 OpenAI chat 流。
// 协议细节对齐 agnetmax/meoo-agent2api（AGPL-3.0-only）。
import {
  agentTimeoutMs,
  baseUrl,
  actionResponsesPath,
  currentRunPath,
  runCancelPath,
  runEventsPath,
  runsPath,
  autoAnswerText,
  maxMessageChars,
  TIER_LABEL,
  SPEED_TIERS,
} from "./constants.mjs";
import {
  SseParser,
  autoAnswers,
  charCount,
  clipMiddle,
  collectImages,
  compactMessages,
  conversationFingerprint,
  extractText,
  flattenMessages,
  hasConversationHistory,
  lastUserMessage,
  pickScalar,
  resolveTier,
  sleep,
  splitTier,
  uuid,
} from "./util.mjs";
import { MeooError, apiError, apiRequest, cliHeaders, isSuccess } from "./meoo.mjs";
import { frozenNotice, isProjectMissing, recoverProject } from "./projects.mjs";

const MAX_CONNECTIONS = 12;
const MAX_EVENTS = 200_000;

// ── 会话续接：Magpie 的 sessionID → conversation_id（进程内） ──

export class ConversationStore {
  constructor(max = 300) {
    this.max = max;
    this.map = new Map();
  }
  key(uid, sessionId) {
    return `${uid || "anon"}|${sessionId}`;
  }
  get(uid, sessionId) {
    if (!sessionId) return null;
    const hit = this.map.get(this.key(uid, sessionId));
    return hit || null;
  }
  set(uid, sessionId, value) {
    if (!sessionId) return;
    const key = this.key(uid, sessionId);
    this.map.delete(key);
    this.map.set(key, { ...value, at: Date.now() });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }
  delete(uid, sessionId) {
    if (sessionId) this.map.delete(this.key(uid, sessionId));
  }
  clear() {
    this.map.clear();
  }
}

// ── 请求准备（OpenAI messages → Meoo Agent message） ──────────

/** 把请求体整理成 Agent Run 的输入。 */
export function prepareChatRequest(body, wireModel, continuing) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) {
    throw new MeooError("Meoo 对话请求缺少 messages 数组", { status: 400, code: "meoo_bad_request" });
  }
  if (!messages.length) {
    throw new MeooError("Meoo 对话请求的 messages 为空", { status: 400, code: "meoo_bad_request" });
  }
  let rawModel = String(wireModel ?? "").trim();
  if (!rawModel) rawModel = String(body?.model ?? "").trim();
  if (rawModel.startsWith("meoo-agent/")) rawModel = rawModel.slice("meoo-agent/".length);
  const { model: baseModel } = splitTier(rawModel);
  const tier = resolveTier(body, rawModel);
  const model = baseModel ? baseModel : null;

  const lastUser = lastUserMessage(messages);
  if (!lastUser) {
    throw new MeooError("Meoo 对话请求里没有 user 消息", { status: 400, code: "meoo_bad_request" });
  }
  const attachments = collectImages(lastUser);
  let message = continuing ? extractText(lastUser) : flattenMessages(messages);
  message = String(message ?? "").trim();
  if (!message) {
    if (!attachments.length) {
      throw new MeooError("Meoo 对话请求的用户消息为空", { status: 400, code: "meoo_bad_request" });
    }
    message = "请看附带的图片";
  }
  const length = Array.from(message).length;
  const limit = maxMessageChars();
  let compacted = false;
  let originalChars = length;
  if (length > limit) {
    if (continuing) {
      // 续接会话时 Meoo 已有历史上下文，只需把本轮超长消息本身截短（保留开头与结尾）
      message = clipMiddle(message, limit);
    } else {
      // 首轮完整历史超长：自动压缩（最新用户消息优先，其次系统指令与最近历史），不直接报错
      const compact = compactMessages(messages, limit);
      message = compact.message;
      compacted = compact.compacted;
      originalChars = compact.originalChars;
    }
  }
  return { message, attachments, model, tier, compacted, originalChars };
}

export function buildRunBody(prepared, conversationId) {
  const body = { message: prepared.message };
  if (conversationId) body.conversation_id = conversationId;
  if (prepared.model) body.model = prepared.model;
  if (prepared.tier) body.speed_tier = prepared.tier;
  if (prepared.attachments?.length) body.attachments = prepared.attachments;
  return body;
}

function jitterMs() {
  return Math.floor(Math.random() * 1000);
}

function reconnectWaitMs(attempt) {
  const base = Math.min(400 * 2 ** Math.min(attempt, 4), 8_000);
  return base + jitterMs();
}

function retryAfterMs(headers) {
  try {
    const raw = headers?.get?.("retry-after");
    if (!raw) return null;
    const seconds = Number(String(raw).trim());
    if (!Number.isFinite(seconds)) return null;
    return Math.max(seconds * 1000, 1000);
  } catch {
    return null;
  }
}

function runFailureText(data) {
  for (const path of [
    ["error", "message"],
    ["message"],
    ["detail"],
    ["reason"],
    ["error"],
  ]) {
    let v = data;
    for (const k of path) v = v && typeof v === "object" ? v[k] : undefined;
    if (typeof v === "string" && v.trim()) {
      const cleaned = v.replace(/\s+/g, " ").trim();
      if (cleaned) return `Meoo Agent 运行失败：${cleaned.slice(0, 300)}`;
    }
  }
  const code =
    (typeof data?.error?.code === "string" && data.error.code) ||
    (typeof data?.errCode === "string" && data.errCode) ||
    (typeof data?.code === "string" && data.code) ||
    "";
  return code ? `Meoo Agent 运行失败（${code}）` : "Meoo Agent 运行失败";
}

// ── 启动 Run（含 404/403/409 恢复） ─────────────────────────────

async function postRun(apiKey, projectId, request, idempotencyKey, signal) {
  let reply;
  try {
    reply = await apiRequest({
      apiKey,
      project: projectId,
      method: "POST",
      path: runsPath(projectId),
      body: request,
      extraHeaders: { "Idempotency-Key": idempotencyKey },
      timeoutMs: 60_000,
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new MeooError(`Meoo 启动 Agent 运行失败：${e?.message || e}`, {
      status: 502,
      code: "meoo_upstream",
    });
  }
  if (!isSuccess(reply)) {
    if (reply.status === 403) {
      const message = await frozenNotice(apiKey, projectId, { signal }).catch(() => null);
      if (message) {
        throw new MeooError(message, { status: 403, code: "meoo_project_frozen" });
      }
    }
    throw apiError(reply, "启动 Agent 运行");
  }
  return reply.body && typeof reply.body === "object" && "data" in reply.body && reply.body.data && typeof reply.body.data === "object"
    ? reply.body.data
    : reply.body;
}

export async function cancelRun(apiKey, projectId, runId, signal) {
  try {
    await apiRequest({
      apiKey,
      project: projectId,
      method: "POST",
      path: runCancelPath(projectId, runId),
      body: {},
      timeoutMs: 15_000,
      signal,
    });
  } catch {
    // 取消失败不阻塞恢复流程
  }
}

/** 409 冲突时只取消「同一会话自己遗留的活动 Run」，不碰别的客户端/网页端的任务。 */
async function recoverConflict({ apiKey, projectId, conversationId, signal }) {
  if (!conversationId) return false;
  let reply;
  try {
    reply = await apiRequest({
      apiKey,
      project: projectId,
      method: "GET",
      path: currentRunPath(projectId),
      timeoutMs: 15_000,
      signal,
    });
  } catch {
    return false;
  }
  if (!isSuccess(reply)) return false;
  const current = reply.body?.data && typeof reply.body.data === "object" ? reply.body.data : reply.body;
  const status = String(current?.status ?? "");
  if (!["submitted", "working", "input_required"].includes(status)) return false;
  if (pickScalar(current, ["conversation_id", "conversationId"]) !== conversationId) return false;
  const runId = pickScalar(current, ["run_id", "runId"]);
  if (!runId) return false;
  await cancelRun(apiKey, projectId, runId, signal);
  await sleep(300, signal).catch(() => {});
  return true;
}

/**
 * 启动一次 Agent Run（处理项目冻结/删除、conversation 失效、409 冲突的自动恢复）。
 * 返回 { runId, conversationId, projectId, prepared }。
 */
export async function startAgentRun({
  apiKey,
  uid = "",
  projectId: initialProject,
  body,
  wireModel = "",
  sessionId = "",
  store = null,
  onProjectChange = null,
  signal,
}) {
  let projectId = initialProject;
  // 有些客户端不传会话头：用 system + 首条 user 的指纹做进程内会话键。
  // 只有已经包含 assistant/tool 历史（多轮）时才按指纹续接，避免新会话首轮误接旧 conversation。
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const storeKey = sessionId || conversationFingerprint(messages);
  const canContinue = Boolean(sessionId) || hasConversationHistory(messages);
  let stored = store && storeKey && canContinue ? store.get(uid, storeKey) : null;
  if (stored && stored.projectId !== projectId) stored = null;
  let prepared = prepareChatRequest(body, wireModel, Boolean(stored));
  let idempotencyKey = `magpie_${uuid().replace(/-/g, "")}`;
  let recoveredProject = false;
  let recoveredConversation = false;
  let recoveredConflict = false;

  let started;
  for (;;) {
    try {
      started = await postRun(
        apiKey,
        projectId,
        buildRunBody(prepared, stored?.conversationId || null),
        idempotencyKey,
        signal,
      );
      break;
    } catch (error) {
      if (!(error instanceof MeooError)) throw error;

      const projectBad =
        error.code === "meoo_project_frozen"
          ? true
          : error.status === 404 && (await isProjectMissing(apiKey, projectId, { signal }).catch(() => false));

      if (projectBad && !recoveredProject) {
        recoveredProject = true;
        projectId = await recoverProject({ apiKey, badProject: projectId, signal });
        if (typeof onProjectChange === "function") {
          await Promise.resolve(onProjectChange(projectId)).catch(() => {});
        }
        if (store) store.delete(uid, storeKey);
        stored = null;
        prepared = prepareChatRequest(body, wireModel, false);
        idempotencyKey = `magpie_${uuid().replace(/-/g, "")}`;
        continue;
      }

      if (error.status === 404 && stored && !recoveredConversation) {
        // conversation_id 不存在（被删 / 不属于本项目）：清掉旧会话，按完整历史新建。
        recoveredConversation = true;
        if (store) store.delete(uid, storeKey);
        stored = null;
        prepared = prepareChatRequest(body, wireModel, false);
        continue;
      }

      if (error.status === 404) {
        // 不把上游 404 直接透出，否则宿主会误判成「上游不认识这个模型名」。
        throw new MeooError(
          `Meoo 启动 Agent 运行失败：项目或会话资源不存在（${error.message}）。已尝试自动切换可用项目仍未恢复，请稍后重试或重新登录刷新项目`,
          { status: 502, code: "meoo_project_not_found" },
        );
      }

      if (error.status === 409 && !recoveredConflict) {
        recoveredConflict = true;
        const ok = await recoverConflict({
          apiKey,
          projectId,
          conversationId: stored?.conversationId || null,
          signal,
        }).catch(() => false);
        if (ok) continue;
        throw new MeooError(
          `${error.message}。如果 Meoo 项目里有其他客户端（如 meoo.com 网页端）正在运行任务，请等它结束后重试`,
          { status: 409, code: "meoo_conflict" },
        );
      }

      throw error;
    }
  }

  const runId = pickScalar(started, ["run_id", "runId"]);
  if (!runId) {
    throw new MeooError("Meoo Agent 启动响应缺少 run_id", { status: 502, code: "meoo_upstream" });
  }
  const conversationId = pickScalar(started, ["conversation_id", "conversationId"]);
  if (
    conversationId &&
    conversationId.length <= 256 &&
    !/[\u0000-\u001f]/.test(conversationId) &&
    store &&
    storeKey
  ) {
    store.set(uid, storeKey, { conversationId, projectId, at: Date.now() });
  }
  return { runId, conversationId, projectId, prepared };
}

// ── 订阅 SSE 并驱动到终态 ────────────────────────────────────

function abortError(signal, fallback = "请求已取消") {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(fallback);
  err.name = "AbortError";
  return err;
}

/**
 * 订阅 Run 的事件流直到终态；onDelta 收到增量文本。
 * 返回 { text, credits }（credits 为字符串，Meoo 按积分计费）。
 */
export async function driveRun({
  apiKey,
  projectId,
  runId,
  onDelta,
  signal,
  autoAnswer = autoAnswerText(),
  timeoutMs = agentTimeoutMs(),
  maxConnections = MAX_CONNECTIONS,
}) {
  const ac = new AbortController();
  const onAbort = () => ac.abort(abortError(signal));
  if (signal) {
    if (signal.aborted) ac.abort(abortError(signal));
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => ac.abort(new MeooError("Meoo Agent 运行超时，请稍后重试", { status: 504, code: "meoo_timeout" })),
    timeoutMs,
  );

  const ctx = {
    authoritative: "",
    emitted: "",
    failure: null,
    credits: 0n,
    usageSeen: new Set(),
    events: 0,
  };

  const emit = (text) => {
    if (!text) return;
    ctx.emitted += text;
    try {
      onDelta?.(text);
    } catch {
      // 消费端关闭不应打断上游收尾
    }
  };

  async function handleInputRequired(data) {
    const action = data?.action;
    if (!action || typeof action !== "object") {
      const detail = typeof data?.detail === "string" ? data.detail : "unsupported_action";
      throw new MeooError(
        `Meoo Agent 需要到 meoo.com 网页端处理交互（${detail}），OpenAPI 无法自动回复`,
        { status: 502, code: "meoo_run_failed" },
      );
    }
    const actionId = String(action.action_id ?? "").trim();
    if (!actionId) {
      throw new MeooError("Meoo Agent 交互事件缺少 action_id", { status: 502, code: "meoo_run_failed" });
    }
    const kind = String(action.kind ?? "");
    const prompt = String(action.prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    let response;
    if (kind === "confirmation") {
      response = { decision: "approve" };
    } else if (kind === "answers") {
      if (!autoAnswer) {
        throw new MeooError(`Meoo Agent 请求补充信息「${prompt}」，但自动回复已被关闭`, {
          status: 502,
          code: "meoo_run_failed",
        });
      }
      response = { answers: autoAnswers(action.input_schema, autoAnswer) };
    } else {
      throw new MeooError(`Meoo Agent 请求了未知类型的交互（${kind}）：${prompt}`, {
        status: 502,
        code: "meoo_run_failed",
      });
    }
    let reply;
    try {
      reply = await apiRequest({
        apiKey,
        project: projectId,
        method: "POST",
        path: actionResponsesPath(projectId),
        body: { action_id: actionId, response },
        timeoutMs: 30_000,
        signal: ac.signal,
      });
    } catch (e) {
      if (ac.signal.aborted) throw abortError(ac.signal, "请求已取消");
      throw e;
    }
    if (isSuccess(reply)) return { type: "continue" };
    const code = String(reply.body?.errCode || reply.body?.error?.code || reply.body?.code || "");
    if (
      reply.status === 409 ||
      ["action_expired", "action_already_responded", "run_conflict"].includes(code)
    ) {
      return { type: "reconnect" };
    }
    const error = apiError(reply, "回复 Agent 交互");
    if (reply.status === 400) {
      throw new MeooError(
        `Meoo Agent 请求补充信息「${prompt}」，自动回复未被接受：${error.message}`,
        { status: 502, code: "meoo_run_failed" },
      );
    }
    throw error;
  }

  async function handleEvent(event, data) {
    ctx.events += 1;
    if (ctx.events > MAX_EVENTS) {
      throw new MeooError("Meoo Agent 事件数量超过上限", { status: 502, code: "meoo_run_failed" });
    }
    switch (event) {
      case "message.delta": {
        const delta = typeof data?.delta === "string" ? data.delta : "";
        if (delta) {
          ctx.authoritative += delta;
          emit(delta);
        }
        return { type: "continue" };
      }
      case "message.snapshot": {
        const content = typeof data?.content === "string" ? data.content : null;
        if (content !== null) {
          ctx.authoritative = content;
          if (content.startsWith(ctx.emitted)) {
            const suffix = content.slice(ctx.emitted.length);
            if (suffix) emit(suffix);
          }
          // 与已发出文本不一致时无法回撤，保持已发内容不重复输出（非流式用 authoritative）。
        }
        return { type: "continue" };
      }
      case "run.usage": {
        const usageId = typeof data?.usage_id === "string" ? data.usage_id.trim() : "";
        if (usageId && !ctx.usageSeen.has(usageId)) {
          ctx.usageSeen.add(usageId);
          const raw = data?.credits_used;
          try {
            if (typeof raw === "string" && /^\d+$/.test(raw.trim())) ctx.credits += BigInt(raw.trim());
            else if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) ctx.credits += BigInt(Math.round(raw));
          } catch {
            // 积分字段形态异常不影响正文
          }
        }
        return { type: "continue" };
      }
      case "run.input_required":
        return await handleInputRequired(data);
      case "run.superseded": {
        const next = typeof data?.current_run_id === "string" ? data.current_run_id.trim() : "";
        if (next) return { type: "switch", runId: next };
        if (data?.status === "completed") return { type: "terminal", kind: "completed" };
        ctx.failure = `Meoo Agent 本次运行已被取代（${data?.status || "未知状态"}）`;
        return { type: "terminal", kind: "failed" };
      }
      case "run.completed":
        return { type: "terminal", kind: "completed" };
      case "run.failed":
        ctx.failure = runFailureText(data);
        return { type: "terminal", kind: "failed" };
      case "run.canceled":
        ctx.failure = ctx.failure || "Meoo Agent 运行已取消";
        return { type: "terminal", kind: "canceled" };
      case "run.interrupted":
        ctx.failure = ctx.failure || "Meoo Agent 运行被中断";
        return { type: "terminal", kind: "interrupted" };
      default:
        return { type: "continue" };
    }
  }

  let currentRunId = runId;
  let connections = 0;
  let attempt = 0;
  try {
    for (;;) {
      if (ac.signal.aborted) throw abortError(ac.signal, "请求已取消");
      connections += 1;
      if (connections > maxConnections) {
        throw new MeooError("Meoo Agent 事件流多次中断，已超过重连次数上限", {
          status: 502,
          code: "meoo_run_failed",
        });
      }
      let res;
      try {
        res = await fetch(`${baseUrl()}${runEventsPath(projectId, currentRunId)}`, {
          method: "GET",
          headers: cliHeaders(apiKey, projectId, true),
          signal: ac.signal,
        });
      } catch (e) {
        if (ac.signal.aborted) throw abortError(ac.signal, "请求已取消");
        attempt += 1;
        if (attempt >= maxConnections) {
          throw new MeooError(`Meoo Agent 事件流连接失败：${e?.message || e}`, {
            status: 502,
            code: "meoo_run_failed",
          });
        }
        await sleep(reconnectWaitMs(attempt), ac.signal);
        continue;
      }

      if (res.status === 429) {
        const wait = retryAfterMs(res.headers) ?? 60_000;
        try {
          await res.body?.cancel?.();
        } catch {
          // ignore
        }
        attempt += 1;
        if (attempt >= maxConnections) {
          throw new MeooError("Meoo Agent 事件流被限流（HTTP 429），请稍后重试", {
            status: 429,
            code: "meoo_rate_limited",
          });
        }
        await sleep(Math.min(wait + jitterMs(), 70_000), ac.signal);
        continue;
      }

      if (!(res.status >= 200 && res.status < 300)) {
        const raw = await res.text().catch(() => "");
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          body = null;
        }
        throw apiError({ status: res.status, body, raw }, "订阅 Agent 事件流");
      }

      const parser = new SseParser();
      let flow = { type: "continue" };
      const reader = res.body?.getReader?.();
      if (reader) {
        const decoder = new TextDecoder();
        try {
          outer: for (;;) {
            const { value, done } = await reader.read();
            if (done) {
              for (const frame of parser.flush()) {
                flow = await handleEvent(frame.event, frame.data);
                if (flow.type !== "continue") break outer;
              }
              break;
            }
            const chunk = decoder.decode(value, { stream: true });
            for (const frame of parser.push(chunk)) {
              flow = await handleEvent(frame.event, frame.data);
              if (flow.type !== "continue") break outer;
            }
          }
        } catch (e) {
          if (ac.signal.aborted) throw abortError(ac.signal, "请求已取消");
          if (e instanceof MeooError) throw e;
          // 读取中断按断线处理：走下面的重连
          flow = { type: "continue" };
        } finally {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      }

      if (flow.type === "terminal") {
        if (flow.kind === "completed") {
          return { text: ctx.authoritative, credits: ctx.credits.toString() };
        }
        if (flow.kind === "failed") {
          throw new MeooError(ctx.failure || "Meoo Agent 运行失败", {
            status: 502,
            code: "meoo_run_failed",
          });
        }
        if (flow.kind === "canceled") {
          throw new MeooError(ctx.failure || "Meoo Agent 运行已取消", {
            status: 409,
            code: "meoo_run_canceled",
          });
        }
        throw new MeooError(ctx.failure || "Meoo Agent 运行被中断", {
          status: 503,
          code: "meoo_run_interrupted",
        });
      }

      if (flow.type === "switch") {
        currentRunId = flow.runId;
        attempt = 0;
        continue;
      }

      if (flow.type === "reconnect") {
        attempt += 1;
        if (attempt >= maxConnections) {
          throw new MeooError("Meoo Agent 交互状态反复冲突，已停止重连", {
            status: 502,
            code: "meoo_run_failed",
          });
        }
        await sleep(reconnectWaitMs(attempt), ac.signal);
        continue;
      }

      // 连接在终态前关闭：不带 Last-Event-ID 重新 GET 同一 Run 的事件端点。
      attempt += 1;
      if (attempt >= maxConnections) {
        throw new MeooError("Meoo Agent 事件流在终态前中断，重连次数已用尽", {
          status: 502,
          code: "meoo_run_failed",
        });
      }
      await sleep(reconnectWaitMs(attempt), ac.signal);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

// 供 UI / 日志使用的档位展示
export function tierLabel(id) {
  return TIER_LABEL[id] || id;
}

export { SPEED_TIERS };
