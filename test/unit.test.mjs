// 纯函数单元测试（不访问网络）。
import test from "node:test";
import assert from "node:assert/strict";

import {
  SseParser,
  parseSseFrame,
  splitTier,
  resolveTier,
  extractText,
  flattenMessages,
  lastUserMessage,
  collectImages,
  autoAnswers,
  headerOf,
  charCount,
  clipMiddle,
  compactMessages,
  conversationFingerprint,
  hasConversationHistory,
} from "../src/util.mjs";
import { prepareChatRequest, ConversationStore } from "../src/agent.mjs";
import {
  parseCapabilities,
  catalogToModels,
  staticModels,
  fallbackListing,
  FALLBACK_MODELS,
} from "../src/catalog.mjs";
import { parsePoints, formatAmount } from "../src/usage.mjs";
import { beijingDate, dayOf, hasDailyLoginGrantToday } from "../src/checkin.mjs";
import { normalizeCookie, hasRequiredCookies, cleanProjectInput, MeooError } from "../src/meoo.mjs";
import { snapshotOf, snapshotToAuthResult, finishLogin } from "../src/auth.mjs";
import { parseRequestBody, errorToResponse } from "../src/chat.mjs";

test("splitTier / resolveTier：拆出 @档位 后缀并尊重请求里的 reasoning_effort", () => {
  assert.deepEqual(splitTier("qwen3.7-plus@deep"), { model: "qwen3.7-plus", tier: "deep" });
  assert.deepEqual(splitTier("auto"), { model: "auto", tier: null });
  assert.deepEqual(splitTier("foo@unknown"), { model: "foo@unknown", tier: null });
  assert.deepEqual(splitTier("model@fast@deep"), { model: "model@fast", tier: "deep" });
  assert.deepEqual(splitTier(""), { model: "", tier: null });

  assert.equal(resolveTier({}, "qwen3.7-plus@deep"), "deep");
  assert.equal(resolveTier({ reasoning_effort: "fast" }, "auto"), "fast");
  assert.equal(resolveTier({ reasoning: { effort: "DEEP" } }, "auto"), "deep");
  assert.equal(resolveTier({ speed_tier: "standard" }, "auto"), "standard");
  assert.equal(resolveTier({}, "auto"), null);
  // 模型后缀优先于 reasoning_effort
  assert.equal(resolveTier({ reasoning_effort: "fast" }, "auto@deep"), "deep");
});

test("SseParser：跨 chunk 拼帧、多行 data、忽略注释行", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push(": keep-alive\n\nevent: message.delta\ndata: {\"delta\":\"你"), []);
  const frames = parser.push("好\"}\n\nevent: run.usage\ndata: {\"usage_id\":\"u1\",\ndata: \"credits_used\":\"3\"}\n\n");
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { event: "message.delta", data: { delta: "你好" } });
  assert.deepEqual(frames[1], { event: "run.usage", data: { usage_id: "u1", credits_used: "3" } });

  assert.deepEqual(parser.push("event: run.completed\ndata: {}\n"), []);
  const tailFrames = parser.flush();
  assert.deepEqual(tailFrames, [{ event: "run.completed", data: {} }]);
  assert.deepEqual(parseSseFrame(""), null);
});

test("消息折叠：单条 user 原样，多条带角色标签，data: 图片折成说明", () => {
  assert.equal(flattenMessages([{ role: "user", content: "你好" }]), "你好");

  const folded = flattenMessages([
    { role: "system", content: "你是助手" },
    { role: "user", content: "问题一" },
    { role: "assistant", content: "回答一" },
    { role: "user", content: "问题二" },
  ]);
  assert.match(folded, /^\[系统指令\]\n你是助手/);
  assert.match(folded, /\[用户\]\n问题一/);
  assert.match(folded, /\[助手\]\n回答一/);
  assert.match(folded, /\[用户\]\n问题二$/);

  const parts = [
    { type: "text", text: "看看图" },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ];
  const text = extractText({ role: "user", content: parts });
  assert.match(text, /看看图/);
  assert.match(text, /\[图片\]/);
  assert.match(text, /data URL/);

  assert.deepEqual(collectImages({ role: "user", content: parts }), [
    { kind: "image", url: "https://example.com/a.png" },
  ]);

  assert.equal(lastUserMessage([
    { role: "user", content: "一" },
    { role: "assistant", content: "二" },
    { role: "user", content: "三" },
  ]).content, "三");
});

test("autoAnswers：优先用 schema 默认值，否则兜底话术", () => {
  assert.deepEqual(
    autoAnswers(
      {
        type: "object",
        properties: { answer: { type: "string", default: "默认回答" } },
        required: ["answer"],
      },
      "请按你的最佳判断继续",
    ),
    { answer: "默认回答" },
  );
  assert.deepEqual(autoAnswers({}, "继续"), { answer: "继续" });
  assert.deepEqual(
    autoAnswers({ properties: { a: { type: "number", default: 3 }, b: { type: "string" } } }, "继续"),
    { a: "3", b: "继续" },
  );
});

test("prepareChatRequest：模型前缀、档位、续接折叠与大小上限", () => {
  const body = { model: "qwen3.7-plus@deep", messages: [{ role: "user", content: "你好" }] };
  const first = prepareChatRequest(body, "meoo-agent/qwen3.7-plus@deep", false);
  assert.equal(first.model, "qwen3.7-plus");
  assert.equal(first.tier, "deep");
  assert.equal(first.message, "你好");
  assert.deepEqual(first.attachments, []);

  const multi = [
    { role: "user", content: "第一轮" },
    { role: "assistant", content: "回复" },
    { role: "user", content: "第二轮" },
  ];
  assert.equal(prepareChatRequest({ messages: multi }, "auto", true).message, "第二轮");
  assert.match(prepareChatRequest({ messages: multi }, "auto", false).message, /第一轮[\s\S]*第二轮/);

  assert.throws(
    () => prepareChatRequest({ messages: [] }, "auto", false),
    (e) => e instanceof MeooError && e.status === 400 && e.code === "meoo_bad_request",
  );
  assert.throws(
    () => prepareChatRequest({}, "auto", false),
    (e) => e instanceof MeooError && e.status === 400,
  );
  // 超长消息不再报错：自动压缩到上限内，并保留开头与结尾
  const huge = "开头-mark-" + "字".repeat(150_000) + "-结尾-tail";
  const compacted = prepareChatRequest({ messages: [{ role: "user", content: huge }] }, "auto", false);
  assert.equal(compacted.compacted, true);
  assert.ok(charCount(compacted.message) <= 100_000);
  assert.match(compacted.message, /上下文压缩说明/);
  assert.match(compacted.message, /开头-mark-/);
  assert.match(compacted.message, /-结尾-tail/);

  // 续接会话时只截短本轮消息，不再带上历史
  const continuedHuge = prepareChatRequest(
    { messages: [{ role: "user", content: "之前的问题" }, { role: "assistant", content: "回答" }, { role: "user", content: huge }] },
    "auto",
    true,
  );
  assert.ok(charCount(continuedHuge.message) <= 100_000);
  assert.doesNotMatch(continuedHuge.message, /之前的问题/);
  assert.match(continuedHuge.message, /开头-mark-/);
  assert.match(continuedHuge.message, /-结尾-tail/);

  const imageOnly = prepareChatRequest(
    { messages: [{ role: "user", content: [{ type: "text", text: "" }, { type: "image_url", image_url: { url: "https://example.com/p.png" } }] }] },
    "auto",
    false,
  );
  assert.ok(imageOnly.attachments.length === 1);
  assert.equal(imageOnly.attachments[0].url, "https://example.com/p.png");
});

test("ConversationStore：按 uid|sessionId 隔离并限制条数", () => {
  const store = new ConversationStore(3);
  store.set("u1", "s1", { conversationId: "c1", projectId: "p1" });
  store.set("u2", "s1", { conversationId: "c2", projectId: "p1" });
  assert.equal(store.get("u1", "s1").conversationId, "c1");
  assert.equal(store.get("u2", "s1").conversationId, "c2");
  assert.equal(store.get("u1", ""), null);
  store.set("u1", "s2", { conversationId: "c3", projectId: "p1" });
  store.set("u1", "s3", { conversationId: "c4", projectId: "p1" });
  store.set("u1", "s4", { conversationId: "c5", projectId: "p1" });
  assert.equal(store.map.size, 3);
  assert.equal(store.get("u1", "s1"), null); // 最旧的被淘汰
  store.delete("u2", "s1");
  assert.equal(store.get("u2", "s1"), null);
});

test("parseCapabilities：过滤不可用模型并解析档位与默认值", () => {
  const catalog = parseCapabilities({
    models: [
      { id: "auto", name: "Auto", availability: "available" },
      { id: "qwen3.7-plus", name: "Qwen 3.7 Plus", availability: "available" },
      { id: "legacy-1", name: "Legacy", availability: "unavailable" },
      { id: "auto", name: "重复" },
      { id: "bad\u0000id" },
      { id: "", name: "空" },
    ],
    speed_tiers: [
      { id: "fast", name: "快速" },
      { id: "deep", name: "" },
    ],
    defaults: { model: "auto", speed_tier: "deep" },
  });
  assert.deepEqual(catalog.models.map((m) => m.id), ["auto", "qwen3.7-plus"]);
  assert.deepEqual(catalog.tiers, [
    { id: "fast", name: "快速" },
    { id: "deep", name: "深度" },
  ]);
  assert.equal(catalog.defaultModel, "auto");
  assert.equal(catalog.defaultTier, "deep");

  // 没有 availability 字段时全部保留；没有 speed_tiers 时用默认三档
  const bare = parseCapabilities({ models: [{ id: "auto", name: "Auto" }] });
  assert.deepEqual(bare.models.map((m) => m.id), ["auto"]);
  assert.deepEqual(bare.tiers.map((t) => t.id), ["fast", "standard", "deep"]);

  assert.throws(() => parseCapabilities({ models: null }));
  // 支持 {data:{models}} 再包一层
  assert.equal(parseCapabilities({ data: { models: [{ id: "x" }] } }).models[0].id, "x");
});

test("catalogToModels / staticModels / fallbackListing：模型形状与变体", () => {
  const listed = catalogToModels({
    models: [
      { id: "auto", name: "Auto" },
      { id: "qwen3.7-plus", name: "Qwen 3.7 Plus" },
    ],
    tiers: [
      { id: "fast", name: "快速" },
      { id: "standard", name: "标准" },
      { id: "deep", name: "深度" },
    ],
    defaultModel: "auto",
  });
  const auto = listed.auto;
  assert.equal(auto.providerID, "meoo-agent");
  assert.equal(auto.default, true);
  assert.ok(auto.api.url.endsWith("/open/v1"));
  assert.deepEqual(Object.keys(auto.variants), ["fast", "standard", "deep"]);
  assert.equal(auto.capabilities.reasoning, true);
  assert.equal(auto.capabilities.toolcall, false);
  assert.equal(auto.capabilities.temperature, false);
  assert.equal(auto.capabilities.input.image, false);
  assert.equal(listed["qwen3.7-plus"].default, undefined);

  const statics = staticModels();
  for (const row of FALLBACK_MODELS) {
    assert.equal(statics[row.id].tool_call, false);
    assert.equal(statics[row.id].reasoning, true);
    assert.deepEqual(statics[row.id].modalities.input, ["text"]);
    assert.deepEqual(Object.keys(statics[row.id].variants), ["fast", "standard", "deep"]);
  }

  const backed = fallbackListing(statics, "上游不可用");
  assert.equal(backed[Symbol.for("magpie.fellBack")], true);
  assert.equal(backed[Symbol.for("magpie.fellBackWhy")], "上游不可用");
  assert.ok(backed.auto);
});

test("parsePoints / formatAmount：积分账本解析", () => {
  const parsed = parsePoints({
    account: { availableBalance: 12345, totalConsumed: 678.5, frozenBalance: 0 },
    activeGrants: [
      {
        sourceType: "DAILY_LOGIN",
        grantDetails: [
          { remainingAmount: 2000, expiresDate: "2099-12-31T00:00:00Z" },
          { remainingAmount: 0, expiresDate: "2099-01-01" },
        ],
      },
      { sourceType: "PACKAGE", grantDetails: [{ remainingAmount: 100, expiresDate: "2098-01-01" }] },
    ],
  });
  assert.equal(parsed.available, 12345);
  assert.equal(parsed.consumed, 678.5);
  assert.equal(parsed.frozen, 0);
  assert.equal(parsed.grants.length, 2);
  assert.equal(parsed.grants[0].expiresDate, "2099-12-31");
  assert.equal(parsed.nextExpiry, "2098-01-01");

  // 再包一层 data；全空时字段为 null
  assert.equal(
    parsePoints({ data: { account: { availableBalance: "88" } } }).available,
    88,
  );
  const empty = parsePoints({});
  assert.equal(empty.available, null);
  assert.equal(empty.consumed, null);
  assert.equal(empty.nextExpiry, null);

  assert.equal(formatAmount(12345), "12345");
  assert.equal(formatAmount(678.5), "678.50");
  assert.equal(formatAmount(0.001), "0");
});

test("签到判定：北京日与 DAILY_LOGIN 发放记录", () => {
  const ms = Date.UTC(2026, 0, 1, 16, 30); // 北京时间 2026-01-02 00:30
  assert.equal(beijingDate(ms), "2026-01-02");
  assert.equal(dayOf("2026-01-02T00:30:00+08:00"), "2026-01-02");
  assert.equal(dayOf(String(ms)), "2026-01-02");
  assert.equal(dayOf("not-a-date"), "");

  const grants = [
    {
      sourceType: "DAILY_LOGIN",
      grantDetails: [{ effectiveDate: "2026-01-02" }],
    },
  ];
  assert.equal(hasDailyLoginGrantToday(grants, "2026-01-02"), true);
  assert.equal(hasDailyLoginGrantToday(grants, "2026-01-03"), false);
  assert.equal(
    hasDailyLoginGrantToday([{ sourceType: "PACKAGE", grantDetails: [{ effectiveDate: "2026-01-02" }] }], "2026-01-02"),
    false,
  );
});

test("Cookie 与项目输入规整", () => {
  assert.equal(
    normalizeCookie('Cookie: oneday_sid=abc; login_oneday_ticket=xyz; bad; =x; foo=1'),
    "oneday_sid=abc; login_oneday_ticket=xyz; foo=1",
  );
  assert.equal(hasRequiredCookies("oneday_sid=abc; login_oneday_ticket=xyz"), true);
  assert.equal(hasRequiredCookies("oneday_sid=abc"), false);

  assert.equal(cleanProjectInput("https://meoo.com/chat/my-app"), "my-app");
  assert.equal(cleanProjectInput(" demo-app "), "demo-app");
  assert.equal(cleanProjectInput(""), "");
  assert.throws(() => cleanProjectInput("bad/id"), /urlId/);
});

test("登录快照：oauth access JSON 与 api metadata 都能读出", () => {
  const oauth = snapshotOf({
    type: "oauth",
    access: JSON.stringify({
      v: 1,
      apiKey: "meoo_ak_abc",
      userId: "u1",
      name: "张三",
      projectUrlId: "demo-app",
      cookie: "oneday_sid=a; login_oneday_ticket=b",
    }),
    uid: "u1",
  });
  assert.deepEqual(oauth, {
    apiKey: "meoo_ak_abc",
    userId: "u1",
    name: "张三",
    projectUrlId: "demo-app",
    cookie: "oneday_sid=a; login_oneday_ticket=b",
  });

  const api = snapshotOf({
    type: "api",
    key: "meoo_ak_def",
    metadata: { userId: "u2", name: "李四", projectUrlId: "p2", cookie: "c=1" },
  });
  assert.equal(api.apiKey, "meoo_ak_def");
  assert.equal(api.userId, "u2");
  assert.equal(api.name, "李四");
  assert.equal(api.projectUrlId, "p2");
  assert.equal(api.cookie, "c=1");

  assert.equal(snapshotOf({ type: "api", key: "meoo_ak_def" }).name, "");
  assert.equal(snapshotOf({ type: "oauth", access: "not-json" }), null);
  assert.equal(snapshotOf(null), null);

  const result = snapshotToAuthResult(oauth);
  assert.equal(result.type, "success");
  assert.equal(result.expires, 0);
  assert.equal(result.accountId, "张三");
  assert.equal(result.uid, "u1");
  assert.equal(JSON.parse(result.access).apiKey, "meoo_ak_abc");
});

test("finishLogin：拒绝项目服务 AK / 非法 key / 缺字段 Cookie（不访问网络）", async () => {
  await assert.rejects(finishLogin({ apiKey: "meoo_project_service_abc" }), /项目服务 AK/);
  await assert.rejects(finishLogin({ apiKey: "sk-123" }), /meoo_ak_/);
  await assert.rejects(
    finishLogin({ apiKey: "meoo_ak_ok", cookie: "foo=bar" }),
    /oneday_sid/,
  );
});

test("parseRequestBody / headerOf / errorToResponse", async () => {
  assert.deepEqual(parseRequestBody('{"a":1}'), { a: 1 });
  assert.deepEqual(parseRequestBody(new TextEncoder().encode('{"a":2}')), { a: 2 });
  assert.equal(parseRequestBody("not json"), null);
  assert.equal(parseRequestBody(null), null);

  assert.equal(headerOf({ "X-Meoo-Session": "s1" }, "x-meoo-session"), "s1");
  assert.equal(headerOf(new Headers({ "x-meoo-session": "s2" }), "X-Meoo-Session"), "s2");
  assert.equal(headerOf([["x-meoo-session", "s3"]], "x-meoo-session"), "s3");
  assert.equal(headerOf(undefined, "x"), "");

  const expired = errorToResponse(
    new MeooError("登录失效", { status: 401, code: "meoo_auth", signIn: "expired" }),
  );
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired");
  const expiredBody = await expired.json();
  assert.equal(expiredBody.error.type, "authentication_error");
  assert.equal(expiredBody.error.code, "meoo_auth");

  const notFound = errorToResponse(new MeooError("不存在", { status: 404, code: "meoo_x" }));
  assert.equal(notFound.status, 502);

  const limited = errorToResponse(new MeooError("限流", { status: 429, code: "meoo_rate_limited" }));
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.type, "rate_limit_error");

  const abort = Object.assign(new Error("取消"), { name: "AbortError" });
  assert.equal(errorToResponse(abort).status, 499);

  const unknown = errorToResponse(new Error("boom"));
  assert.equal(unknown.status, 502);
  assert.match((await unknown.json()).error.message, /boom/);
});

test("compactMessages：超长多轮上下文自动压缩（最新用户优先、最近历史、严格限长）", () => {
  assert.equal(charCount("你好😀"), 3);
  assert.equal(clipMiddle("abcdefghij", 8).length <= 8, true);
  assert.match(clipMiddle("aaaa" + "中".repeat(50) + "zzzz", 40), /中间省略/);

  const system = "系统规则头部-" + "S".repeat(30_000) + "-系统规则尾部";
  const history = [];
  for (let i = 0; i < 60; i++) {
    history.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `历史第${i}轮-${"H".repeat(8_000)}`,
    });
  }
  const latest = "最新问题开头-" + "L".repeat(500_000) + "-最新问题结尾";
  const messages = [{ role: "system", content: system }, ...history, { role: "user", content: latest }];
  const out = compactMessages(messages, 100_000);
  const n = charCount(out.message);
  assert.equal(out.compacted, true);
  assert.equal(out.originalChars, charCount(flattenMessages(messages)));
  assert.ok(n <= 100_000, `压缩后 ${n} 字符`);
  assert.ok(n > 50_000, "应尽量利用预算");
  assert.match(out.message, /上下文压缩说明/);
  assert.match(out.message, /系统规则头部-/);
  assert.match(out.message, /最新问题开头-/);
  assert.match(out.message, /最新问题结尾/);
  assert.match(out.message, /历史第5\d轮/);
  assert.doesNotMatch(out.message, /历史第0轮/);
  assert.match(out.message, /省略更早的/);

  // 没超限时原样返回
  const small = compactMessages([{ role: "user", content: "你好" }], 100_000);
  assert.equal(small.compacted, false);
  assert.equal(small.message, "你好");
});

test("conversationFingerprint / hasConversationHistory：无会话头时按前缀指纹续接", () => {
  const sys = { role: "system", content: "你是编程助手" };
  const u1 = { role: "user", content: "帮我写一个登录页面" };
  const a1 = { role: "assistant", content: "好的" };
  const u2 = { role: "user", content: "再加验证码" };
  const first = [sys, u1];
  const second = [sys, u1, a1, u2];
  assert.match(conversationFingerprint(first), /^fp:/);
  assert.equal(conversationFingerprint(first), conversationFingerprint(second));
  assert.equal(hasConversationHistory(first), false);
  assert.equal(hasConversationHistory(second), true);
  assert.notEqual(
    conversationFingerprint([{ role: "user", content: "另一个问题" }]),
    conversationFingerprint([u1]),
  );
  assert.equal(conversationFingerprint([]), "");
});
