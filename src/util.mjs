// 纯工具函数：字段读取、SSE 解析、消息折叠、OpenAI 响应构造。
import { SPEED_TIERS } from "./constants.mjs";

export function uuid() {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
      });
}

/** 标量转字符串（string / number / boolean），否则空串。 */
export function scalar(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return "";
}

/** 从对象的多个候选键里取第一个非空字符串。 */
export function pickScalar(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const got = scalar(obj[key]);
    if (got) return got;
  }
  return "";
}

/** 从对象的多个候选键里取第一个非空文本。 */
export function pickText(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 数字或数字字符串 → number；否则 null。 */
export function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** 去控制字符、压空白、按码点截断。 */
export function cleanText(raw, max = 300) {
  const s = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join("") : s;
}

export function tail(token) {
  const s = String(token ?? "");
  return s.length <= 4 ? s : s.slice(-4);
}

/** cli-compat 业务包装 `{success, data}` 拆包；OpenAPI 直出对象原样返回。 */
export function envelopeData(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  if (!Object.prototype.hasOwnProperty.call(body, "data")) return body;
  const keys = Object.keys(body);
  const wrapped =
    "success" in body ||
    "errCode" in body ||
    "code" in body ||
    (keys.length <= 3 && "message" in body);
  return wrapped ? body.data : body;
}

/** 取业务码（errCode / error.code / error.errCode / code）。 */
export function errorCode(body) {
  if (!body || typeof body !== "object") return "";
  for (const get of [
    () => body.errCode,
    () => body.error?.code,
    () => body.error?.errCode,
    () => body.code,
  ]) {
    const v = get();
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 从错误体里取可读文案。 */
export function errorText(body, raw = "") {
  if (body && typeof body === "object") {
    for (const get of [
      () => body.message,
      () => body.errMsg,
      () => body.error?.message,
      () => body.msg,
      () => body.detail,
      () => body.error,
    ]) {
      const v = get();
      if (typeof v === "string" && v.trim()) return cleanText(v, 300);
    }
  }
  const s = String(raw ?? "").trim();
  if (!s || s.startsWith("<") || s.startsWith("{") || s.startsWith("[")) return "";
  return cleanText(s, 300);
}

// ── OpenAI 兼容响应 ────────────────────────────────────────────

export function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

export function errorResponse(status, message, { type = "upstream_error", code = "" } = {}) {
  return jsonResponse(
    { error: { message: String(message ?? "未知错误"), type, code: code || undefined } },
    status,
  );
}

// ── SSE（具名事件）解析 ────────────────────────────────────────

/** 增量 SSE 帧解析器：push 字符串，返回 [{event, data}]。 */
export class SseParser {
  constructor() {
    this.buf = "";
  }

  push(chunk) {
    this.buf += chunk;
    const frames = [];
    for (;;) {
      const m = /\r?\n\r?\n/.exec(this.buf);
      if (!m) break;
      const raw = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      const parsed = parseSseFrame(raw);
      if (parsed) frames.push(parsed);
    }
    return frames;
  }

  flush() {
    const rest = this.buf;
    this.buf = "";
    const parsed = parseSseFrame(rest);
    return parsed ? [parsed] : [];
  }
}

export function parseSseFrame(frame) {
  let event = "";
  const dataLines = [];
  for (const rawLine of String(frame).split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const idx = rawLine.indexOf(":");
    const field = idx === -1 ? rawLine : rawLine.slice(0, idx);
    let value = idx === -1 ? "" : rawLine.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value.trim();
    else if (field === "data") dataLines.push(value);
  }
  if (!event && !dataLines.length) return null;
  let data = null;
  if (dataLines.length) {
    const raw = dataLines.join("\n");
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }
  return { event, data };
}

// ── 模型 / 档位 ────────────────────────────────────────────────

/** 拆 `模型id@档位`（Magpie 的 variants 会拼进模型 id）；只认三个已知档位。 */
export function splitTier(raw) {
  const text = String(raw ?? "").trim();
  const m = /^(.*)@(fast|standard|deep)$/.exec(text);
  if (m && m[1].trim()) return { model: m[1].trim(), tier: m[2] };
  return { model: text, tier: null };
}

/** 从请求里解析 speed_tier：模型后缀 > reasoning_effort > speed_tier 字段。 */
export function resolveTier(body, rawModel) {
  const fromModel = splitTier(rawModel);
  if (fromModel.tier) return fromModel.tier;
  for (const candidate of [body?.reasoning_effort, body?.reasoning?.effort, body?.speed_tier]) {
    const v = String(candidate ?? "").trim().toLowerCase();
    if (SPEED_TIERS.includes(v)) return v;
  }
  return null;
}

// ── 消息折叠（OpenAI chat messages → Meoo Agent message） ─────

/** 从 content part 里取公网图片 URL（data: 不支持）。 */
export function partImageUrl(part) {
  if (!part || typeof part !== "object") return null;
  const kind = String(part.type ?? "");
  if (!["image_url", "input_image", "image"].includes(kind)) return null;
  let raw = null;
  if (typeof part.image_url === "string") raw = part.image_url;
  else if (part.image_url && typeof part.image_url === "object") raw = part.image_url.url;
  else if (typeof part.url === "string") raw = part.url;
  if (typeof raw !== "string") return null;
  return raw.trim();
}

/** 一条消息的文本内容（图片折成占位说明）。 */
export function extractText(message) {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const segments = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.text === "string") {
      const kind = String(part.type ?? "text");
      if (["text", "input_text", "output_text"].includes(kind)) segments.push(part.text);
      continue;
    }
    const url = partImageUrl(part);
    if (url) {
      if (url.startsWith("data:")) {
        segments.push("（附带了一张内嵌 data URL 图片；Meoo Agent OpenAPI 只接受公网图片 URL，图片未发送）");
      } else {
        segments.push("[图片]");
      }
    }
  }
  return segments.join("\n");
}

/** 把整段 messages 折叠成一条给 Agent 的文本（新会话首轮用）。 */
export function flattenMessages(messages) {
  const meaningful = (Array.isArray(messages) ? messages : []).filter(
    (m) => extractText(m).trim().length > 0,
  );
  if (meaningful.length === 1 && meaningful[0]?.role === "user") {
    return extractText(meaningful[0]);
  }
  const parts = [];
  for (const m of meaningful) {
    const role = String(m.role ?? "user");
    const label =
      role === "system" || role === "developer"
        ? "系统指令"
        : role === "assistant"
          ? "助手"
          : role === "tool"
            ? "工具结果"
            : "用户";
    parts.push(`[${label}]\n${extractText(m).trim()}`);
  }
  return parts.join("\n\n");
}

export function lastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messages[i];
  }
  return null;
}

// ── 超长上下文压缩（首轮完整历史超过单轮上限时自动压缩，而不是报错） ──

/** 按 Unicode 码点计字符数（与上游对中文的计数方式一致）。 */
export function charCount(text) {
  return Array.from(String(text ?? "")).length;
}

/** 保留开头与结尾、中间省略，结果严格不超过 budget 个字符。 */
export function clipMiddle(text, budget) {
  const raw = String(text ?? "");
  const chars = Array.from(raw);
  const limit = Math.max(0, Math.floor(budget));
  if (chars.length <= limit) return raw;
  if (limit <= 24) return chars.slice(0, limit).join("");
  let keep = limit - 40;
  let omitted = chars.length - keep;
  const marker = `\n…[中间省略 ${omitted} 字符]…\n`;
  keep = limit - charCount(marker);
  if (keep <= 0) return chars.slice(0, limit).join("");
  const head = Math.ceil(keep * 0.65);
  const tail = Math.max(keep - head, 0);
  omitted = chars.length - head - tail;
  const out =
    chars.slice(0, head).join("") +
    `\n…[中间省略 ${omitted} 字符]…\n` +
    (tail > 0 ? chars.slice(chars.length - tail).join("") : "");
  const outChars = Array.from(out);
  return outChars.length <= limit ? out : chars.slice(0, limit).join("");
}

const ROLE_LABEL = {
  system: "系统指令",
  developer: "系统指令",
  assistant: "助手",
  tool: "工具结果",
  user: "用户",
};

function roleLabel(role) {
  return ROLE_LABEL[role] || "用户";
}

function historyEntryText(entry, budget) {
  return clipMiddle(entry.text, budget);
}

/** 从最近往前挑选历史消息，返回 { text, kept, omitted }。 */
function pickHistory(entries, budget) {
  if (!entries.length || budget < 48) {
    return { text: "", kept: 0, omitted: entries.length };
  }
  const picked = [];
  let left = budget;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const prefix = `[${roleLabel(entry.role)}]\n`;
    const sep = picked.length ? 2 : 0;
    const fullCost = charCount(prefix) + charCount(entry.text) + sep;
    if (fullCost <= left) {
      picked.push(`${prefix}${entry.text}`);
      left -= fullCost;
      continue;
    }
    // 放不下整条：若剩余空间够，把当前这条截断后放进去（保留最近的一段），更早的全部省略
    const avail = left - sep - charCount(prefix);
    if (avail >= 40) {
      picked.push(`${prefix}${historyEntryText(entry, avail)}`);
    }
    break;
  }
  picked.reverse();
  return { text: picked.join("\n\n"), kept: picked.length, omitted: entries.length - picked.length };
}

/**
 * 把 messages 折叠成一条给 Agent 的文本；超过 maxChars 时自动压缩：
 * - 最新用户消息优先完整保留，过长时保留开头与结尾；
 * - 系统指令截断到配额；
 * - 历史消息从最近往前保留，更早的省略；
 * - 开头附一段压缩说明，总长度严格不超过 maxChars。
 * 返回 { message, compacted, originalChars }。
 */
export function compactMessages(messages, maxChars = 100_000) {
  const list = (Array.isArray(messages) ? messages : [])
    .map((m) => ({ role: String(m?.role ?? "user"), text: extractText(m).trim() }))
    .filter((m) => m.text.length > 0);
  const full = flattenMessages(messages);
  const totalChars = charCount(full);
  const limit = Math.max(Math.floor(Number(maxChars) || 0), 500);
  if (totalChars <= limit) {
    return { message: full, compacted: false, originalChars: totalChars };
  }

  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const sysTexts = [];
  const history = [];
  let lastUserText = "";
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item.role === "system" || item.role === "developer") sysTexts.push(item.text);
    else if (i === lastUserIdx) lastUserText = item.text;
    else history.push(item);
  }
  const sysText = sysTexts.join("\n\n");
  const sLen = charCount(sysText);
  const uLen = charCount(lastUserText);
  const hLen = history.reduce(
    (sum, item, i) => sum + charCount(roleLabel(item.role)) + 3 + charCount(item.text) + (i ? 2 : 0),
    0,
  );

  const noteReserve = 260;
  const bodyBudget = Math.max(limit - noteReserve, 200);
  const onlyUser = !sysText && !history.length;

  let sysAlloc = 0;
  let histAlloc = 0;
  let userAlloc = 0;
  if (onlyUser) {
    userAlloc = bodyBudget;
  } else {
    const sysCap = Math.floor(bodyBudget * (history.length ? 0.18 : 0.3));
    const histCap = Math.floor(bodyBudget * 0.25);
    const sysWanted = Math.min(sLen, sysCap);
    const histWanted = Math.min(hLen, histCap);
    userAlloc = Math.min(uLen, Math.max(bodyBudget - sysWanted - histWanted, 0));
    let spare = bodyBudget - userAlloc - sysWanted - histWanted;
    histAlloc = Math.min(hLen, histWanted + Math.floor(spare * 0.6));
    spare = bodyBudget - userAlloc - histAlloc - sysWanted;
    sysAlloc = Math.min(sLen, sysWanted + Math.max(spare, 0));
  }

  const hist = pickHistory(history, histAlloc);
  const parts = [];
  if (sysText && sysAlloc > 0) {
    const truncated = sysAlloc < sLen;
    parts.push(`[${truncated ? "系统指令（已截断）" : "系统指令"}]\n${clipMiddle(sysText, sysAlloc)}`);
  }
  if (hist.text) parts.push(hist.text);
  if (lastUserText) {
    parts.push(`[用户]\n${clipMiddle(lastUserText, userAlloc)}`);
  }

  const notes = [`原始上下文共 ${totalChars} 字符，超过 Meoo Agent 单轮 ${limit} 字符上限，已自动压缩`];
  if (sysText) notes.push(sysAlloc < sLen ? `系统指令截断保留 ${sysAlloc} 字符` : "系统指令已保留");
  if (lastUserText) notes.push(uLen > userAlloc ? "最新用户消息保留开头与结尾" : "最新用户消息已完整保留");
  if (history.length) {
    notes.push(
      hist.omitted > 0
        ? `保留最近 ${hist.kept} 条历史、省略更早的 ${hist.omitted} 条`
        : `保留全部 ${hist.kept} 条历史`,
    );
  }
  let note = `[上下文压缩说明] ${notes.join("；")}。请优先依据最新用户消息和保留的上下文回答。\n\n`;
  if (charCount(note) > noteReserve) note = "[上下文压缩说明] 原始上下文过长，已自动压缩。\n\n";

  let message = note + parts.join("\n\n");
  // 兜底：极端的数字位数/分隔符导致超限时，从系统指令与历史部分再削，尽量不动最新用户消息
  if (charCount(message) > limit) {
    message = clipMiddle(message, limit);
  }
  return { message, compacted: true, originalChars: totalChars };
}

/** 无 sessionID 时的会话指纹：system 前部 + 第一条 user 前部（多轮对话前缀稳定）。 */
export function conversationFingerprint(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const firstUser = list.find((m) => m?.role === "user");
  if (!firstUser) return "";
  const sys = list.find((m) => m?.role === "system" || m?.role === "developer");
  const basis = `${extractText(sys).trim().slice(0, 200)}\u0001${extractText(firstUser).trim().slice(0, 400)}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < basis.length; i++) {
    const code = basis.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  h2 = (h2 ^ (h1 >>> 13)) >>> 0;
  return `fp:${h1.toString(36)}${h2.toString(36)}`;
}

/** 是否已经包含多轮对话（assistant / tool 消息），只有多轮时才按指纹续接。 */
export function hasConversationHistory(messages) {
  return (Array.isArray(messages) ? messages : []).some(
    (m) => m?.role === "assistant" || m?.role === "tool",
  );
}

/** 收集最后一条用户消息里的公网图片（最多 10 张）。 */
export function collectImages(message) {
  const out = [];
  const seen = new Set();
  if (!message || !Array.isArray(message.content)) return out;
  for (const part of message.content) {
    const url = partImageUrl(part);
    if (!url) continue;
    if (!(url.startsWith("https://") || url.startsWith("http://"))) continue;
    if (url.length > 4096 || /[\s\u0000-\u001f]/.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ kind: "image", url });
    if (out.length >= 10) break;
  }
  return out;
}

/** run.input_required(kind=answers) 的自动回复：schema 默认值，否则兜底话术。 */
export function autoAnswers(schema, fallbackText) {
  const props = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object"
    ? schema.properties
    : null;
  let keys = Array.isArray(schema?.required)
    ? schema.required.map((k) => String(k ?? "").trim()).filter(Boolean)
    : [];
  if (!keys.length && props) keys = Object.keys(props).slice(0, 4);
  if (!keys.length) keys = ["answer"];
  const answers = {};
  for (const key of keys.slice(0, 4)) {
    const prop = props && typeof props[key] === "object" ? props[key] : null;
    const dflt = prop?.default;
    let value;
    if (typeof dflt === "string" && dflt.trim()) value = dflt.trim();
    else if (typeof dflt === "number" || typeof dflt === "boolean") value = String(dflt);
    else value = fallbackText;
    answers[String(key).slice(0, 1000)] = Array.from(String(value)).slice(0, 10_000).join("");
  }
  return answers;
}

/** 读 init.headers（plain object / Headers / 二元组数组）里的某个头。 */
export function headerOf(headers, name) {
  if (!headers) return "";
  const target = String(name).toLowerCase();
  try {
    if (typeof headers.get === "function") {
      return headers.get(name) ?? "";
    }
  } catch {
    // ignore
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === target) return String(pair[1] ?? "");
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return String(v ?? "");
    }
  }
  return "";
}

export function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      const err = new Error("已取消");
      err.name = "AbortError";
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/** 把外部 signal 与超时合并成一个 signal（Node 20+ / Bun 都有 AbortSignal.any）。 */
export function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  const ac = new AbortController();
  const onAbort = () => ac.abort(signal.reason ?? new Error("aborted"));
  if (signal.aborted) ac.abort(signal.reason ?? new Error("aborted"));
  else signal.addEventListener("abort", onAbort, { once: true });
  timeout.addEventListener("abort", () => ac.abort(timeout.reason ?? new Error("timeout")), { once: true });
  return ac.signal;
}
