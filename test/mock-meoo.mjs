// 本地 mock Meoo 服务器：实现插件用到的控制面 / OpenAPI / 网页接口，供单元测试与
// 真实 Magpie CLI 端到端验证（MEOO_BASE=http://127.0.0.1:<port>）。
import http from "node:http";
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function beijingToday() {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function buildEvents(run) {
  const message = run.message || "";
  if (message.includes("失败")) {
    return [
      { type: "message.delta", data: { delta: "部分输出…" } },
      { type: "message.snapshot", data: { content: "部分输出…" } },
      { type: "run.failed", data: { error: { message: "模拟上游失败原因" } } },
    ];
  }
  if (message.includes("确认")) {
    return [
      { type: "message.delta", data: { delta: "正在处理…" } },
      {
        type: "run.input_required",
        data: { action: { action_id: `act_${run.runId}`, kind: "confirmation", prompt: "是否继续？" } },
      },
      { type: "message.delta", data: { delta: "已确认继续。" } },
      { type: "run.usage", data: { usage_id: `u_${run.runId}`, credits_used: "5" } },
      { type: "run.completed", data: {} },
    ];
  }
  if (message.includes("补充")) {
    return [
      {
        type: "run.input_required",
        data: {
          action: {
            action_id: `act_${run.runId}`,
            kind: "answers",
            prompt: "请补充细节",
            input_schema: {
              type: "object",
              properties: { answer: { type: "string", default: "默认回答" } },
              required: ["answer"],
            },
          },
        },
      },
      { type: "message.delta", data: { delta: "已收到补充。" } },
      { type: "run.completed", data: {} },
    ];
  }
  if (message.includes("断线")) {
    return [
      { type: "message.delta", data: { delta: "前半段" } },
      { type: "message.delta", data: { delta: "后半段" } },
      { type: "message.snapshot", data: { content: "前半段后半段" } },
      { type: "run.usage", data: { usage_id: `u_${run.runId}`, credits_used: "2" } },
      { type: "run.completed", data: {} },
    ];
  }
  if (message.includes("慢")) {
    return [
      { type: "message.delta", data: { delta: "第一段" } },
      { type: "message.delta", data: { delta: "第二段" } },
      { type: "message.snapshot", data: { content: "第一段第二段" } },
      { type: "run.completed", data: {} },
    ];
  }
  if (message.includes("拦截")) {
    return [
      { type: "message.delta", data: { delta: "很快的回复" } },
      { type: "run.completed", data: {} },
    ];
  }
  const reply = `这是 Mock Meoo 的回复（模型 ${run.model || "auto"}${run.speed_tier ? `@${run.speed_tier}` : ""}）`;
  return [
    { type: "message.delta", data: { delta: reply.slice(0, 6) } },
    { type: "message.delta", data: { delta: reply.slice(6) } },
    { type: "message.snapshot", data: { content: reply } },
    { type: "run.usage", data: { usage_id: `u_${run.runId}`, credits_used: "3" } },
    { type: "run.completed", data: {} },
  ];
}

/**
 * 启动 mock 服务器。返回 { url, port, state, close }。
 * state 可在测试中修改：projects、entitlementMode（granted|already|none）、force429 等。
 */
export async function startMockMeoo(overrides = {}, { port: listenPort = 0 } = {}) {
  const state = {
    apiKey: "meoo_ak_mock_123456",
    uid: "u1001",
    projects: [{ url_id: "demo-app", name: "演示应用", status: "active" }],
    entitlementMode: "already", // granted | already | none
    autoApproveDevice: false,
    runs: [],
    actions: [],
    requests: [],
    seq: 0,
    activeRun: null,
    ...overrides,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method || "GET";
      const auth = String(req.headers.authorization || "");
      const cookie = String(req.headers.cookie || "");
      const hasValidCookie =
        /(?:^|;\s*)oneday_sid=([^;]+)/.test(cookie) &&
        /(?:^|;\s*)login_oneday_ticket=([^;]+)/.test(cookie) &&
        !/expired/i.test(cookie);

      if (method !== "GET" || path.startsWith("/open/") || path.startsWith("/api/")) {
        state.requests.push({ method, path, headers: { ...req.headers }, url: req.url });
      }

      const requireAuth = () => {
        if (auth !== `Bearer ${state.apiKey}`) {
          sendJson(res, 401, { errCode: "UNAUTHORIZED", message: "invalid api key" });
          return false;
        }
        return true;
      };

      if (method === "GET" && path === "/__state") {
        return sendJson(res, 200, {
          runs: state.runs.map((r) => ({
            runId: r.runId,
            projectId: r.projectId,
            conversationId: r.conversationId,
            message: r.message,
            model: r.model,
            speed_tier: r.speed_tier,
            status: r.status,
            requestId: r.requestId,
            idempotencyKey: r.idempotencyKey,
          })),
          actions: state.actions.map((a) => ({ action_id: a.action_id, response: a.response, runId: a.runId })),
          canceled: state.canceled || [],
          projects: state.projects,
          requestCount: state.requests.length,
        });
      }

      // ── 网页接口 ───────────────────────────────────────────────
      if (method === "GET" && path === "/api/v1/user/me") {
        if (!hasValidCookie) {
          return sendJson(res, 401, { errCode: "NEED_LOGIN", message: "need login" });
        }
        return sendJson(res, 200, {
          success: true,
          data: { user_id: state.uid, username: "测试用户", tenant_id: "t1" },
        });
      }

      if (method === "POST" && path === "/api/v1/cli/auth/session") {
        state.seq += 1;
        const sessionId = `sess_${state.seq}`;
        state.deviceSessions ??= new Map();
        state.deviceSessions.set(sessionId, { status: "pending" });
        return sendJson(res, 200, { success: true, data: { sessionId } });
      }

      if (method === "GET" && path.startsWith("/api/v1/cli/auth/session/")) {
        const id = decodeURIComponent(path.slice("/api/v1/cli/auth/session/".length));
        const session = state.deviceSessions?.get(id);
        if (!session) return sendJson(res, 404, { errCode: "NOT_FOUND", message: "session not found" });
        if (state.autoApproveDevice && session.status === "pending") {
          session.status = "approved";
          session.apiKey = state.apiKey;
          session.userId = state.uid;
          session.username = "测试用户";
        }
        if (session.status === "approved") {
          return sendJson(res, 200, {
            success: true,
            data: {
              status: "approved",
              apiKey: session.apiKey || state.apiKey,
              userId: state.uid,
              username: "测试用户",
            },
          });
        }
        return sendJson(res, 200, { success: true, data: { status: session.status } });
      }

      if (method === "POST" && path === "/api/v1/cli/auth/approve") {
        if (!hasValidCookie) {
          return sendJson(res, 401, { errCode: "NEED_LOGIN", message: "need login" });
        }
        const body = await readJson(req);
        const session = state.deviceSessions?.get(body.sessionId);
        if (!session) return sendJson(res, 404, { errCode: "NOT_FOUND", message: "session not found" });
        session.status = "approved";
        session.apiKey = state.apiKey;
        return sendJson(res, 200, { success: true, data: {} });
      }

      if (method === "GET" && path === "/api/mc/entitlement/init") {
        if (!hasValidCookie) {
          return sendJson(res, 401, { errCode: "NEED_LOGIN", message: "need login" });
        }
        if (state.entitlementMode === "granted") {
          return sendJson(res, 200, {
            success: true,
            data: { dailyLoginGranted: true, dailyLoginGrantAmount: 2000 },
          });
        }
        if (state.entitlementMode === "already") {
          return sendJson(res, 200, {
            success: true,
            data: { dailyLoginGranted: false, dailyLoginSkipReason: "ALREADY_GRANTED_TODAY" },
          });
        }
        return sendJson(res, 200, { success: true, data: { dailyLoginGranted: false } });
      }

      // ── 控制面（cli-compat） ───────────────────────────────────
      if (method === "GET" && path === "/open/v1/cli-compat/account/identity") {
        if (!requireAuth()) return;
        return sendJson(res, 200, {
          success: true,
          data: {
            user_id: state.uid,
            name: "测试用户",
            project_url_id: state.projects.find((p) => p.status !== "frozen")?.url_id || "",
          },
        });
      }

      if (method === "GET" && path === "/open/v1/cli-compat/projects") {
        if (!requireAuth()) return;
        return sendJson(res, 200, {
          success: true,
          data: {
            list: state.projects.map((p) => ({ url_id: p.url_id, name: p.name, status: p.status })),
          },
        });
      }

      if (method === "POST" && path === "/open/v1/cli-compat/projects") {
        if (!requireAuth()) return;
        const body = await readJson(req);
        state.seq += 1;
        const created = { url_id: `new-app-${state.seq}`, name: body.name || "AI 服务", status: "active" };
        state.projects.push(created);
        return sendJson(res, 200, { success: true, data: { url_id: created.url_id } });
      }

      if (method === "GET" && path === "/open/v1/cli-compat/account/points") {
        if (!requireAuth()) return;
        return sendJson(res, 200, {
          success: true,
          data: {
            account: { availableBalance: 12345, totalConsumed: 678.5, frozenBalance: 0 },
            activeGrants: state.pointsEmpty
              ? []
              : [
                  {
                    sourceType: "DAILY_LOGIN",
                    sourceTypeName: "每日登录",
                    grantDetails: [
                      { remainingAmount: 2000, expiresDate: "2099-12-31T00:00:00Z", effectiveDate: beijingToday() },
                    ],
                  },
                ],
          },
        });
      }

      if (method === "GET" && path === "/open/v1/cli-compat/account/entitlement") {
        if (!requireAuth()) return;
        return sendJson(res, 200, { success: true, data: { dailyLoginGranted: false } });
      }

      // ── Agent OpenAPI ──────────────────────────────────────────
      if (method === "GET" && path === "/open/v1/agent/capabilities") {
        if (!requireAuth()) return;
        if (state.capabilitiesStatus) {
          return sendJson(res, state.capabilitiesStatus, { message: "mock capabilities 故障" });
        }
        return sendJson(res, 200, {
          models: [
            { id: "auto", name: "Auto（自动选择）", availability: "available" },
            { id: "qwen3.7-plus", name: "Qwen 3.7 Plus", availability: "available" },
            { id: "qwen3.8-max", name: "Qwen 3.8 Max", availability: "available" },
            { id: "legacy-1", name: "Legacy 1", availability: "unavailable" },
          ],
          speed_tiers: [
            { id: "fast", name: "快速" },
            { id: "standard", name: "标准" },
            { id: "deep", name: "深度" },
          ],
          defaults: { model: "auto", speed_tier: "standard" },
        });
      }

      // 启动 Run
      let m = /^\/open\/v1\/projects\/([^/]+)\/agent\/runs$/.exec(path);
      if (method === "POST" && m) {
        if (!requireAuth()) return;
        const projectId = decodeURIComponent(m[1]);
        const body = await readJson(req);
        const project = state.projects.find((p) => p.url_id === projectId);
        if (!project) {
          return sendJson(res, 404, { errCode: "project_not_found", message: "项目不存在" });
        }
        if (project.status === "frozen") {
          return sendJson(res, 403, { errCode: "project_frozen", message: "项目已冻结" });
        }
        if (state.activeRun) {
          return sendJson(res, 409, { errCode: "run_conflict", message: "该项目已有运行中的任务" });
        }
        state.seq += 1;
        const run = {
          runId: `run_${state.seq}`,
          projectId,
          conversationId: body.conversation_id || `conv_${state.seq}`,
          message: String(body.message ?? ""),
          model: body.model || "",
          speed_tier: body.speed_tier || "",
          attachments: body.attachments || [],
          status: "working",
          cursor: 0,
          awaitingAction: "",
          approved: false,
          dropped: false,
          events: [],
          requestId: req.headers["x-meoo-request-id"] || "",
          idempotencyKey: req.headers["idempotency-key"] || "",
        };
        run.events = buildEvents(run);
        run.dropAfterFirst = run.message.includes("断线");
        run.slow = run.message.includes("慢");
        state.runs.push(run);
        state.activeRun = run;
        return sendJson(res, 200, { data: { run_id: run.runId, conversation_id: run.conversationId } });
      }

      // 当前 Run（409 恢复用）
      m = /^\/open\/v1\/projects\/([^/]+)\/agent\/runs\/current$/.exec(path);
      if (method === "GET" && m) {
        if (!requireAuth()) return;
        const projectId = decodeURIComponent(m[1]);
        const cur = state.activeRun && state.activeRun.projectId === projectId ? state.activeRun : null;
        if (!cur) return sendJson(res, 200, { data: { status: "idle" } });
        return sendJson(res, 200, {
          data: {
            run_id: cur.runId,
            conversation_id: cur.conversationId,
            status: cur.status,
          },
        });
      }

      // 事件流（具名 SSE）
      m = /^\/open\/v1\/projects\/([^/]+)\/agent\/runs\/([^/]+)\/events$/.exec(path);
      if (method === "GET" && m) {
        if (!requireAuth()) return;
        const projectId = decodeURIComponent(m[1]);
        const runId = decodeURIComponent(m[2]);
        const run = state.runs.find((r) => r.runId === runId && r.projectId === projectId);
        if (!run) return sendJson(res, 404, { errCode: "run_not_found", message: "run not found" });

        if (state.forceEvents429 > 0) {
          state.forceEvents429 -= 1;
          return sendJson(
            res,
            429,
            { errCode: "rate_limited", message: "too many requests" },
            { "retry-after": "1" },
          );
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.flushHeaders?.();

        let closed = false;
        req.on("close", () => {
          closed = true;
        });

        const writeEvent = (ev) =>
          new Promise((resolve) => {
            if (closed || res.writableEnded) return resolve();
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev.data ?? {})}\n\n`, () => resolve());
          });

        try {
          if (run.status === "canceled") {
            // 已取消的 Run 补发终态事件
            await writeEvent({ type: "run.canceled", data: {} });
          } else {
            while (!closed) {
              if (run.awaitingAction && !run.approved) {
                await sleep(20);
                continue;
              }
              if (run.status === "canceled") {
                await writeEvent({ type: "run.canceled", data: {} });
                break;
              }
              if (run.cursor >= run.events.length) break;
              const ev = run.events[run.cursor++];
              await writeEvent(ev);
              if (ev.type === "run.input_required") {
                run.awaitingAction = ev.data.action.action_id;
                run.approved = false;
                run.status = "input_required";
              } else if (ev.type === "run.completed") {
                run.status = "completed";
                if (state.activeRun === run) state.activeRun = null;
                break;
              } else if (["run.failed", "run.canceled", "run.interrupted"].includes(ev.type)) {
                run.status = "failed";
                if (state.activeRun === run) state.activeRun = null;
                break;
              }
              if (run.dropAfterFirst && !run.dropped) {
                run.dropped = true;
                break; // 模拟事件流在终态前断线
              }
              await sleep(run.slow ? 600 : 8);
            }
          }
        } finally {
          if (!res.writableEnded) {
            try {
              res.end();
            } catch {
              // ignore
            }
          }
        }
        return;
      }

      // 取消 Run
      m = /^\/open\/v1\/projects\/([^/]+)\/agent\/runs\/([^/]+)\/cancellations$/.exec(path);
      if (method === "POST" && m) {
        if (!requireAuth()) return;
        const runId = decodeURIComponent(m[2]);
        const run = state.runs.find((r) => r.runId === runId);
        if (run) {
          run.status = "canceled";
          if (state.activeRun === run) state.activeRun = null;
        }
        if (state.activeRun && state.activeRun.runId === runId) state.activeRun = null;
        state.canceled = [...(state.canceled || []), runId];
        return sendJson(res, 200, { success: true, data: {} });
      }

      // 回复交互
      m = /^\/open\/v1\/projects\/([^/]+)\/agent\/action-responses$/.exec(path);
      if (method === "POST" && m) {
        if (!requireAuth()) return;
        const body = await readJson(req);
        const run = state.runs.find((r) => r.awaitingAction === body.action_id);
        if (!run) {
          return sendJson(res, 409, { errCode: "action_expired", message: "action expired" });
        }
        state.actions.push({ action_id: body.action_id, response: body.response, runId: run.runId });
        run.approved = true;
        run.awaitingAction = "";
        run.status = "working";
        return sendJson(res, 200, { success: true, data: {} });
      }

      return sendJson(res, 404, { errCode: "NOT_FOUND", message: `mock 未实现：${method} ${path}` });
    } catch (e) {
      try {
        sendJson(res, 500, { errCode: "MOCK_ERROR", message: String(e?.stack || e) });
      } catch {
        // ignore
      }
    }
  });

  await new Promise((resolve) => server.listen(listenPort, "127.0.0.1", resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    port,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** 直接运行本文件时启动 mock 服务器（给 Magpie CLI 手工端到端用）。 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MOCK_PORT || 8791);
  const mock = await startMockMeoo({}, { port });
  console.log(`Mock Meoo 已启动：${mock.url}`);
  console.log(`MEOO_BASE=${mock.url}`);
  console.log(`API Key: ${mock.state.apiKey}`);
  console.log("Cookie: oneday_sid=mock; login_oneday_ticket=mock");
  console.log("可用测试消息：普通 / 确认 / 补充 / 断线 / 失败 / 拦截");
}
