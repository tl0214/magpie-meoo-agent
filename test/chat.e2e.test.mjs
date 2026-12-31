// 插件端到端测试：本地 mock Meoo + 插件 hooks（登录、模型目录、对话流、交互、重连、取消、用量、签到）。
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startMockMeoo } from "./mock-meoo.mjs";
import { MeooAgentPlugin } from "../index.mjs";
import { clearProjectCache } from "../src/projects.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mock;
let hooks;
let cfg;
let authRecord;
const getAuth = async () => authRecord;

function authFromResult(result) {
  return {
    type: "oauth",
    access: result.access,
    refresh: "",
    expires: 0,
    accountId: result.accountId,
    uid: result.uid,
  };
}

function chat(loader, { body, session = "", signal } = {}) {
  const headers = { "content-type": "application/json" };
  if (session) headers["x-meoo-session"] = session;
  return loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
}

before(async () => {
  mock = await startMockMeoo();
  process.env.MEOO_BASE = mock.url;
  process.env.MEOO_AGENT_TIMEOUT_MS = "20000";
  hooks = await MeooAgentPlugin({ client: null });
  cfg = {};
  await hooks.config(cfg);
});

after(async () => {
  await mock.close();
});

beforeEach(() => {
  mock.state.activeRun = null;
  mock.state.entitlementMode = "already";
  mock.state.capabilitiesStatus = 0;
  mock.state.pointsEmpty = false;
  mock.state.autoApproveDevice = false;
  mock.state.projects[0].status = "active";
  clearProjectCache();
});

test("config 钩子：声明 meoo-agent 供应商与静态模型（未登录也可见）", async () => {
  const provider = cfg.provider["meoo-agent"];
  assert.equal(provider.name, "Meoo 秒悟（创作 Agent）");
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(provider.api, `${mock.url}/open/v1`);
  const auto = provider.models.auto;
  assert.equal(auto.tool_call, false);
  assert.equal(auto.reasoning, true);
  assert.deepEqual(auto.modalities.input, ["text"]);
  assert.deepEqual(Object.keys(auto.variants), ["fast", "standard", "deep"]);
});

test("三种登录方式：网页 Cookie / 设备授权 / 个人 API Key", async () => {
  const cookieMethod = hooks.auth.methods.find((m) => m.label.includes("网页 Cookie"));
  const deviceMethod = hooks.auth.methods.find((m) => m.label.includes("设备授权"));
  const apiKeyMethod = hooks.auth.methods.find((m) => m.label.includes("个人 API Key"));

  // Cookie 缺字段：返回 failed（不带 callback）
  const badCookie = await cookieMethod.authorize({ cookie: "foo=bar" });
  assert.equal(badCookie.type, "failed");
  assert.equal(badCookie.callback, undefined);
  assert.match(badCookie.error, /oneday_sid/);

  // Cookie 登录：校验 → 自动签个人 AK → 快照
  const cookieFlow = await cookieMethod.authorize({
    cookie: "oneday_sid=mock; login_oneday_ticket=mock",
  });
  assert.equal(typeof cookieFlow.callback, "function");
  const cookieResult = await cookieFlow.callback();
  assert.equal(cookieResult.type, "success");
  assert.equal(cookieResult.uid, "u1001");
  const snap = JSON.parse(cookieResult.access);
  assert.equal(snap.apiKey, "meoo_ak_mock_123456");
  assert.equal(snap.userId, "u1001");
  assert.equal(snap.name, "测试用户");
  assert.equal(snap.projectUrlId, "demo-app");
  assert.equal(snap.cookie, "oneday_sid=mock; login_oneday_ticket=mock");
  authRecord = authFromResult(cookieResult);

  // 个人 API Key 登录：不带 Cookie
  const badKey = await apiKeyMethod.authorize({ apiKey: "meoo_project_service_abc" });
  assert.equal(badKey.type, "failed");
  assert.match(badKey.error, /项目服务 AK/);
  const keyFlow = await apiKeyMethod.authorize({ apiKey: "meoo_ak_mock_123456" });
  const keyResult = await keyFlow.callback();
  assert.equal(keyResult.type, "success");
  const keySnap = JSON.parse(keyResult.access);
  assert.equal(keySnap.apiKey, "meoo_ak_mock_123456");
  assert.equal(keySnap.cookie, undefined);
  assert.equal(keySnap.projectUrlId, "demo-app");

  // 设备授权登录
  const deviceFlow = await deviceMethod.authorize();
  assert.match(deviceFlow.url, /\/cli\/login\?session_id=sess_/);
  assert.equal(deviceFlow.opened, false);
  mock.state.autoApproveDevice = true;
  const deviceResult = await deviceFlow.callback();
  assert.equal(deviceResult.type, "success");
  assert.equal(JSON.parse(deviceResult.access).apiKey, "meoo_ak_mock_123456");
  mock.state.autoApproveDevice = false;
});

test("provider.models：实时目录过滤不可用模型并展开档位；失败时兜底", async () => {
  const provider = cfg.provider["meoo-agent"];
  const listed = await hooks.provider.models(provider, { auth: authRecord });
  assert.deepEqual(Object.keys(listed).sort(), ["auto", "qwen3.7-plus", "qwen3.8-max"]);
  assert.equal(listed.auto.default, true);
  assert.equal(listed.auto.name, "Auto（自动选择）");
  assert.equal(listed["qwen3.7-plus"].providerID, "meoo-agent");
  assert.deepEqual(Object.keys(listed["qwen3.7-plus"].variants), ["fast", "standard", "deep"]);
  assert.equal(listed["qwen3.7-plus"].capabilities.toolcall, false);

  // 登录失效：抛出带 signIn 的错误，让 Magpie 标记账号
  const badAuth = {
    type: "oauth",
    access: JSON.stringify({ v: 1, apiKey: "meoo_ak_wrong", userId: "u1", name: "x", projectUrlId: "demo-app" }),
    uid: "u1",
  };
  await assert.rejects(
    hooks.provider.models(provider, { auth: badAuth }),
    (e) => e.signIn === "expired",
  );

  // 上游 5xx：保留原列表并打兜底标记
  mock.state.capabilitiesStatus = 500;
  const backed = await hooks.provider.models(provider, { auth: authRecord });
  assert.equal(backed[Symbol.for("magpie.fellBack")], true);
  assert.match(String(backed[Symbol.for("magpie.fellBackWhy")]), /读取 Meoo 模型目录失败/);
  assert.ok(backed.auto && backed["qwen3.7-plus"]);
  mock.state.capabilitiesStatus = 0;
});

test("非流式对话：模型档位拆分、请求指纹、会话续接只发最新 user 消息", async () => {
  const loader = await hooks.auth.loader(getAuth);
  assert.equal(loader.baseURL, `${mock.url}/open/v1`);

  const res = await chat(loader, {
    session: "sess_a",
    body: {
      model: "qwen3.7-plus@deep",
      stream: false,
      messages: [{ role: "user", content: "你好" }],
    },
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.object, "chat.completion");
  assert.equal(json.model, "qwen3.7-plus@deep");
  assert.equal(json.choices[0].message.role, "assistant");
  assert.equal(json.choices[0].message.content, "这是 Mock Meoo 的回复（模型 qwen3.7-plus@deep）");
  assert.equal(json.choices[0].finish_reason, "stop");
  assert.equal(json.usage.total_tokens, 0);

  const run1 = mock.state.runs.at(-1);
  assert.equal(run1.model, "qwen3.7-plus");
  assert.equal(run1.speed_tier, "deep");
  assert.equal(run1.message, "你好");
  assert.deepEqual(run1.attachments, []);

  const runReq = mock.state.requests
    .filter((r) => r.method === "POST" && /\/agent\/runs$/.test(r.path))
    .at(-1);
  assert.equal(runReq.headers.authorization, "Bearer meoo_ak_mock_123456");
  assert.equal(runReq.headers["x-meoo-client"], "cli");
  assert.match(runReq.headers["x-meoo-cli-version"], /^\d+\.\d+\.\d+$/);
  assert.match(runReq.headers["x-meoo-request-id"], /^cli_req_/);
  assert.equal(runReq.headers["oneday-app-id"], "demo-app");
  assert.match(runReq.headers["idempotency-key"], /^magpie_/);

  // 第二个会话请求：同一 sessionID 续接 conversation_id，只发最新一条 user 消息
  const res2 = await chat(loader, {
    session: "sess_a",
    body: {
      model: "auto",
      stream: false,
      messages: [
        { role: "user", content: "你好" },
        { role: "assistant", content: "这是 Mock Meoo 的回复" },
        { role: "user", content: "第二轮问题" },
        { role: "system", content: "更新后的系统提示" },
        { type: "user", role: "user", content: "最后一条" },
      ],
    },
  });
  assert.equal(res2.status, 200);
  const run2 = mock.state.runs.at(-1);
  assert.equal(run2.conversationId, run1.conversationId);
  assert.equal(run2.message, "最后一条");
  assert.equal(run2.model, "auto");
  assert.equal(run2.speed_tier, "");

  // 不同 sessionID：不复用 conversation_id，折叠完整历史（含系统提示）
  const res3 = await chat(loader, {
    session: "sess_b",
    body: {
      model: "auto@fast",
      stream: false,
      messages: [
        { role: "system", content: "你是 Meoo 助手" },
        { role: "user", content: "新会话问题" },
      ],
    },
  });
  assert.equal(res3.status, 200);
  const run3 = mock.state.runs.at(-1);
  assert.notEqual(run3.conversationId, run1.conversationId);
  assert.match(run3.message, /^\[系统指令\]\n你是 Meoo 助手/);
  assert.match(run3.message, /\[用户\]\n新会话问题/);
  assert.equal(run3.model, "auto");
  assert.equal(run3.speed_tier, "fast");
});

test("流式对话：OpenAI chat.completion.chunk SSE，末帧 finish_reason=stop + [DONE]", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const res = await chat(loader, {
    session: "sess_stream",
    body: {
      model: "qwen3.8-max@fast",
      stream: true,
      messages: [{ role: "user", content: "你好" }],
    },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const raw = await res.text();
  const lines = raw.split("\n").filter((l) => l.startsWith("data: "));
  assert.equal(lines.at(-1), "data: [DONE]");
  const chunks = lines.slice(0, -1).map((l) => JSON.parse(l.slice(6)));
  assert.equal(chunks[0].object, "chat.completion.chunk");
  assert.equal(chunks[0].model, "qwen3.8-max@fast");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
  assert.equal(text, "这是 Mock Meoo 的回复（模型 qwen3.8-max@fast）");
  // message.snapshot 与已发增量一致，不应重复输出
  assert.equal(text.split("这是 Mock Meoo").length - 1, 1);
  const last = chunks.at(-1);
  assert.equal(last.choices[0].finish_reason, "stop");
  assert.equal(last.usage.total_tokens, 0);

  const run = mock.state.runs.at(-1);
  assert.equal(run.model, "qwen3.8-max");
  assert.equal(run.speed_tier, "fast");
});

test("run.input_required：confirmation 自动批准，answers 用 schema 默认值回复", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const confirmed = await chat(loader, {
    session: "sess_confirm",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "请先确认这个操作" }] },
  });
  assert.equal(confirmed.status, 200);
  const confirmedJson = await confirmed.json();
  assert.equal(confirmedJson.choices[0].message.content, "正在处理…已确认继续。");
  const confirmAction = mock.state.actions.at(-1);
  assert.deepEqual(confirmAction.response, { decision: "approve" });
  assert.match(confirmAction.action_id, /^act_run_/);

  const answered = await chat(loader, {
    session: "sess_answer",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "请补充细节" }] },
  });
  assert.equal(answered.status, 200);
  const answeredJson = await answered.json();
  assert.equal(answeredJson.choices[0].message.content, "已收到补充。");
  const answerAction = mock.state.actions.at(-1);
  assert.deepEqual(answerAction.response, { answers: { answer: "默认回答" } });

  // 流式路径同样处理交互
  const streamed = await chat(loader, {
    session: "sess_confirm_stream",
    body: { model: "auto", stream: true, messages: [{ role: "user", content: "流式确认一下" }] },
  });
  const raw = await streamed.text();
  assert.match(raw, /已确认继续。/);
  assert.match(raw, /data: \[DONE\]/);
});

test("事件流在终态前断线：自动重连并继续，最终文本完整且不重复", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const res = await chat(loader, {
    session: "sess_reconnect",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "测试断线重连" }] },
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].message.content, "前半段后半段");
  const run = mock.state.runs.at(-1);
  assert.equal(run.dropped, true);
  // 事件端点被连接了两次（断线一次 + 重连一次）
  const eventGets = mock.state.requests.filter((r) => /\/events$/.test(r.path) && r.path.includes(run.runId));
  assert.ok(eventGets.length >= 2);
});

test("运行失败与登录失效的错误语义", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const failed = await chat(loader, {
    session: "sess_fail",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "这次会失败" }] },
  });
  assert.equal(failed.status, 502);
  const failedJson = await failed.json();
  assert.match(failedJson.error.message, /模拟上游失败原因/);
  assert.equal(failedJson.error.code, "meoo_run_failed");

  // 流式中途失败：HTTP 200 已发出，错误以 SSE error 帧返回
  const streamFailed = await chat(loader, {
    session: "sess_fail_stream",
    body: { model: "auto", stream: true, messages: [{ role: "user", content: "流式失败" }] },
  });
  assert.equal(streamFailed.status, 200);
  const raw = await streamFailed.text();
  assert.match(raw, /"error":\{"message":"Meoo Agent 运行失败：模拟上游失败原因"/);
  assert.match(raw, /"code":"meoo_run_failed"/);

  // API Key 失效：401 + X-Magpie-Sign-In: expired
  const badAuth = {
    type: "oauth",
    access: JSON.stringify({ v: 1, apiKey: "meoo_ak_wrong", userId: "u1", name: "x", projectUrlId: "demo-app" }),
    uid: "u1",
  };
  const badLoader = await hooks.auth.loader(async () => badAuth);
  const expired = await chat(badLoader, {
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "你好" }] },
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired");
  const expiredJson = await expired.json();
  assert.equal(expiredJson.error.type, "authentication_error");
});

test("项目被冻结：自动切到活跃项目；没有活跃项目时自动新建", async () => {
  const loader = await hooks.auth.loader(getAuth);
  mock.state.projects[0].status = "frozen";
  clearProjectCache();
  const res = await chat(loader, {
    session: "sess_frozen",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "你好" }] },
  });
  assert.equal(res.status, 200);
  const run = mock.state.runs.at(-1);
  assert.notEqual(run.projectId, "demo-app");
  assert.match(run.projectId, /^new-app-/);
  mock.state.projects[0].status = "active";
  clearProjectCache();
});

test("409 冲突：只取消同一会话自己的遗留 Run 后重试；别的会话的 Run 报可读错误", async () => {
  const loader = await hooks.auth.loader(getAuth);
  // 先建立 sess_a 的 conversation
  const first = await chat(loader, {
    session: "sess_a",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "建立会话" }] },
  });
  assert.equal(first.status, 200);
  const conv = mock.state.runs.at(-1).conversationId;

  // 模拟同会话的遗留活动 Run
  mock.state.activeRun = {
    projectId: "demo-app",
    runId: "run_stale",
    conversationId: conv,
    status: "working",
  };
  mock.state.canceled = [];
  const retried = await chat(loader, {
    session: "sess_a",
    body: {
      model: "auto",
      stream: false,
      messages: [
        { role: "user", content: "建立会话" },
        { role: "assistant", content: "好" },
        { role: "user", content: "重试这一轮" },
      ],
    },
  });
  assert.equal(retried.status, 200);
  assert.ok(mock.state.canceled.includes("run_stale"));
  assert.equal(mock.state.runs.at(-1).message, "重试这一轮");

  // 其他会话的活动 Run：不取消，返回 409 与可读提示
  mock.state.activeRun = {
    projectId: "demo-app",
    runId: "run_other",
    conversationId: "conv_other_client",
    status: "working",
  };
  mock.state.canceled = [];
  const conflict = await chat(loader, {
    session: "sess_a",
    body: {
      model: "auto",
      stream: false,
      messages: [
        { role: "user", content: "建立会话" },
        { role: "assistant", content: "好" },
        { role: "user", content: "再来一轮" },
      ],
    },
  });
  assert.equal(conflict.status, 409);
  const conflictJson = await conflict.json();
  assert.equal(conflictJson.error.type, "conflict_error");
  assert.match(conflictJson.error.message, /其他客户端/);
  assert.deepEqual(mock.state.canceled, []);
});

test("客户端中断：取消上游 Run 并释放项目的活动槽位", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const ac = new AbortController();
  const res = await chat(loader, {
    session: "sess_abort",
    signal: ac.signal,
    body: { model: "auto", stream: true, messages: [{ role: "user", content: "慢一点回复" }] },
  });
  assert.equal(res.status, 200);
  assert.equal(mock.state.activeRun?.runId, mock.state.runs.at(-1).runId);
  const run = mock.state.runs.at(-1);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (let i = 0; i < 20 && !seen.includes("第一段"); i++) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  assert.match(seen, /第一段/);
  ac.abort();
  await reader.cancel().catch(() => {});
  await sleep(400);

  assert.ok((mock.state.canceled || []).includes(run.runId));
  assert.equal(mock.state.activeRun, null);
});

test("usage / checkin / chat.headers 钩子", async () => {
  // 用量
  const usage = await hooks.auth.usage(getAuth);
  assert.equal(usage.plan, "Meoo 秒悟");
  assert.equal(usage.user, "测试用户");
  const balance = usage.windows.find((w) => w.name === "积分");
  assert.deepEqual(balance, { name: "积分", balance: 12345, unit: "积分" });
  assert.deepEqual(usage.windows.find((w) => w.name === "累计消耗"), {
    name: "累计消耗",
    display: "678.50 积分",
    aside: true,
  });
  assert.equal(usage.windows.find((w) => w.name === "最早到期").display, "2099-12-31");

  // 签到：今天已领 → claimed + credit 0
  mock.state.entitlementMode = "already";
  let checkin = await hooks.auth.checkin(getAuth);
  assert.equal(checkin.outcome, "claimed");
  assert.equal(checkin.credit, 0);

  // 刚发放
  mock.state.entitlementMode = "granted";
  checkin = await hooks.auth.checkin(getAuth);
  assert.equal(checkin.outcome, "claimed");
  assert.equal(checkin.credit, 2000);
  assert.match(checkin.message, /2000/);

  // 无发放
  mock.state.entitlementMode = "none";
  checkin = await hooks.auth.checkin(getAuth);
  assert.equal(checkin.outcome, "failed");

  // Cookie 过期 → failed 且提示重新登录
  const expiredAuth = {
    type: "oauth",
    access: JSON.stringify({
      v: 1,
      apiKey: "meoo_ak_mock_123456",
      userId: "u1001",
      name: "测试用户",
      projectUrlId: "demo-app",
      cookie: "oneday_sid=expired; login_oneday_ticket=expired",
    }),
    uid: "u1001",
  };
  checkin = await hooks.auth.checkin(async () => expiredAuth);
  assert.equal(checkin.outcome, "failed");
  assert.match(checkin.message, /失效/);

  // 没有网页 Cookie：只读核对今天已到账 → claimed 0；读不到任何发放 → ineligible
  const noCookieAuth = {
    type: "oauth",
    access: JSON.stringify({
      v: 1,
      apiKey: "meoo_ak_mock_123456",
      userId: "u1001",
      name: "测试用户",
      projectUrlId: "demo-app",
    }),
    uid: "u1001",
  };
  checkin = await hooks.auth.checkin(async () => noCookieAuth);
  assert.equal(checkin.outcome, "claimed");
  assert.equal(checkin.credit, 0);
  mock.state.pointsEmpty = true;
  checkin = await hooks.auth.checkin(async () => noCookieAuth);
  assert.equal(checkin.outcome, "ineligible");
  mock.state.pointsEmpty = false;
  mock.state.entitlementMode = "already";

  // chat.headers：只给 meoo-agent 的请求加会话头
  const out = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "meoo-agent" }, sessionID: "ses_xyz" }, out);
  assert.equal(out.headers["x-meoo-session"], "ses_xyz");
  const other = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "other" }, sessionID: "ses_xyz" }, other);
  assert.deepEqual(other.headers, {});
});

test("loader：只翻译 /chat/completions，其他路径给出可读 404", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const res = await loader.fetch(`${loader.baseURL}/models`, { method: "GET" });
  assert.equal(res.status, 404);
  const json = await res.json();
  assert.equal(json.error.code, "meoo_unsupported_route");
  assert.match(json.error.message, /chat\/completions/);
});

test("超长上下文：自动压缩到单轮上限内并正常返回（复现 74 万字符场景）", async () => {
  const loader = await hooks.auth.loader(getAuth);

  // 1) 多轮长历史（Coding Agent 常见场景）：system + 40 轮历史 + 短的最新提问
  const history = [];
  for (let i = 0; i < 40; i++) {
    history.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `第${i}轮历史内容：${"这是一段很长的上下文材料。".repeat(1500)}`,
    });
  }
  const longHistory = [
    { role: "system", content: "你是资深工程师，回答要简洁。\n" + "系统规则说明。".repeat(3000) },
    ...history,
    { role: "user", content: "最新问题：请总结上面的要点并给出下一步。" },
  ];
  const originalChars = longHistory.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(originalChars > 700_000);

  const res = await chat(loader, {
    session: "sess_long_history",
    body: { model: "auto", stream: false, messages: longHistory },
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.match(json.choices[0].message.content, /Mock Meoo 的回复/);
  const run1 = mock.state.runs.at(-1);
  const sent1 = run1.message;
  assert.ok(Array.from(sent1).length <= 100_000, `实际发送 ${Array.from(sent1).length} 字符`);
  assert.match(sent1, /上下文压缩说明/);
  assert.match(sent1, /最新问题：请总结上面的要点并给出下一步。/);
  assert.match(sent1, /系统规则/);

  // 2) 单条 user 消息本身就 749,518 字符（保留开头与结尾）
  const head = "用户超长输入的开头-SEGMENT_HEAD-";
  const tail = "-SEGMENT_TAIL_结尾";
  const huge = head + "甲".repeat(749_518 - head.length - tail.length) + tail;
  assert.equal(huge.length, 749_518);
  const res2 = await chat(loader, {
    session: "sess_long_single",
    body: { model: "auto", stream: false, messages: [{ role: "user", content: huge }] },
  });
  assert.equal(res2.status, 200);
  const run2 = mock.state.runs.at(-1);
  const sent2 = run2.message;
  assert.ok(Array.from(sent2).length <= 100_000);
  assert.match(sent2, /SEGMENT_HEAD-/);
  assert.match(sent2, /-SEGMENT_TAIL_结尾/);
  assert.match(sent2, /中间省略/);

  // 3) 流式同样可用
  const res3 = await chat(loader, {
    session: "sess_long_stream",
    body: { model: "auto", stream: true, messages: [{ role: "user", content: huge }] },
  });
  assert.equal(res3.status, 200);
  const sse = await res3.text();
  assert.match(sse, /chat\.completion\.chunk/);
  assert.match(sse, /\[DONE\]/);
  const run3 = mock.state.runs.at(-1);
  assert.ok(Array.from(run3.message).length <= 100_000);
});

test("无会话头：按 system+首条 user 指纹续接，且新会话首轮不会误接", async () => {
  const loader = await hooks.auth.loader(getAuth);
  const sys = { role: "system", content: "你是助手，请记住指纹会话测试标记。" };
  const u1 = { role: "user", content: "第一轮：记一个只有本会话才有的口令 ALPHA-7319" };

  const r1 = await chat(loader, {
    body: { model: "auto", stream: false, messages: [sys, u1] },
  });
  assert.equal(r1.status, 200);
  const run1 = mock.state.runs.at(-1);
  assert.equal(run1.message.includes("第一轮"), true);

  const r2 = await chat(loader, {
    body: {
      model: "auto",
      stream: false,
      messages: [sys, u1, { role: "assistant", content: "收到口令" }, { role: "user", content: "第二轮：口令是什么" }],
    },
  });
  assert.equal(r2.status, 200);
  const run2 = mock.state.runs.at(-1);
  assert.equal(run2.conversationId, run1.conversationId);
  assert.equal(run2.message, "第二轮：口令是什么");

  // 新会话首轮（首条 user 不同）→ 新 conversation
  const r3 = await chat(loader, {
    body: { model: "auto", stream: false, messages: [{ role: "user", content: "一个全新的问题 BETA" }] },
  });
  assert.equal(r3.status, 200);
  const run3 = mock.state.runs.at(-1);
  assert.notEqual(run3.conversationId, run1.conversationId);
});
