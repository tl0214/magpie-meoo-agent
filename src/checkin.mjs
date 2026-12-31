// 每日登录积分（签到）。
// 网页端「签到」实际是：当天第一次带登录态访问时，由 GET /api/mc/entitlement/init
// 自动发放 daily_login 权益（每日约 2000 积分）。该接口只认网页 Cookie
// （oneday_sid + login_oneday_ticket），Bearer API Key 打过去是 401 NEED_LOGIN。
import { getEntitlement, getPoints, getWebEntitlementInit } from "./meoo.mjs";
import { num, scalar } from "./util.mjs";
import { formatAmount, parsePoints } from "./usage.mjs";

/** 北京日期（YYYY-MM-DD）。 */
export function beijingDate(ms = Date.now()) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
}

/** 上游发放记录里的日期（YYYY-MM-DD… 或时间戳）→ 北京日。 */
export function dayOf(raw) {
  const text = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n > 1_000_000_000) return beijingDate(n < 100_000_000_000 ? n * 1000 : n);
  }
  return "";
}

/** 积分账本里是否有今天（北京日）的 DAILY_LOGIN 发放记录。 */
export function hasDailyLoginGrantToday(activeGrants, today) {
  if (!today) return false;
  for (const grant of Array.isArray(activeGrants) ? activeGrants : []) {
    if (!grant || typeof grant !== "object") continue;
    const sourceType = String(grant.sourceType ?? grant.source ?? "").toUpperCase();
    const sourceName = String(grant.sourceTypeName ?? "");
    if (sourceType !== "DAILY_LOGIN" && !sourceName.includes("每日登录")) continue;
    const details =
      Array.isArray(grant.grantDetails) && grant.grantDetails.length ? grant.grantDetails : [grant];
    for (const detail of details) {
      const raw = scalar(detail?.effectiveDate ?? detail?.grantDate ?? detail?.createdAt);
      if (raw && dayOf(raw) === today) return true;
    }
  }
  return false;
}

/** 无 Cookie 时的只读证据：控制面 entitlement + points 里今天是否已到账。 */
async function controlEvidenceToday({ apiKey, project, signal }) {
  try {
    const ent = await getEntitlement(apiKey, project, { signal });
    if (ent?.dailyLoginGranted === true || ent?.data?.dailyLoginGranted === true) return true;
  } catch {
    // 继续看 points
  }
  try {
    const points = await getPoints(apiKey, project, { signal });
    const parsed = parsePoints(points);
    const grants = points?.activeGrants ?? points?.data?.activeGrants ?? [];
    return hasDailyLoginGrantToday(grants, beijingDate()) || parsed.grants.some(
      (g) => g.sourceType.toUpperCase() === "DAILY_LOGIN",
    );
  } catch {
    return null;
  }
}

/** 调用签到钩子；返回 Magpie 的 { outcome, credit?, message }。 */
export async function claimDailyLogin({ snapshot, apiKey, project = "", signal }) {
  const cookie = String(snapshot?.cookie || "").trim();

  if (!cookie) {
    // 没有 Cookie：不能主动领，只能只读核对今天是否已到账
    const granted = await controlEvidenceToday({ apiKey, project, signal });
    if (granted === true) {
      return {
        outcome: "claimed",
        credit: 0,
        message: "今日每日登录积分已到账（账号未绑定网页 Cookie，无法主动领取）",
      };
    }
    return {
      outcome: "ineligible",
      message:
        "当前账号没有绑定 meoo.com 网页 Cookie，无法领取每日登录积分：请用「网页 Cookie 登录」重新登录一次（会自动保存 Cookie），或到 meoo.com 手动登录领取",
    };
  }

  const res = await getWebEntitlementInit(cookie, { signal });
  if (res.needLogin) {
    return {
      outcome: "failed",
      message:
        "网页 Cookie 已失效（NEED_LOGIN）：请重新用「网页 Cookie 登录」登录 meoo.com 并粘贴最新整行 Cookie（Cookie 大约一天就会过期）",
    };
  }
  if (!res.ok) {
    return {
      outcome: "failed",
      message: `签到失败：${res.detail || `HTTP ${res.reply.status}`}`,
    };
  }

  const data = res.data && typeof res.data === "object" ? res.data : {};
  if (data.dailyLoginGranted === true) {
    const amount = num(data.dailyLoginGrantAmount) ?? 0;
    if (amount > 0) {
      return {
        outcome: "claimed",
        credit: amount,
        message: `每日登录已到账 ${formatAmount(amount)} 积分`,
      };
    }
    return {
      outcome: "failed",
      message: "签到接口回报已发放，但没有可识别的积分金额，请在 meoo.com 确认到账",
    };
  }

  const skipReason = String(data.dailyLoginSkipReason ?? "").trim();
  if (skipReason === "ALREADY_GRANTED_TODAY") {
    // 今天的领取已成立（上游明确说今天已领）：按契约仍报 claimed，credit 给 0
    return { outcome: "claimed", credit: 0, message: "今日每日登录积分已到账" };
  }
  const upper = skipReason.toUpperCase();
  if (
    upper.includes("INELIGIBLE") ||
    upper.includes("NOT_ELIGIBLE") ||
    upper.includes("DISABLED")
  ) {
    return {
      outcome: "ineligible",
      message: `当前账号没有可领取的每日登录积分${skipReason ? `（${skipReason}）` : ""}`,
    };
  }
  return {
    outcome: "failed",
    message: `今日无新发放，未确认到账${skipReason ? `（${skipReason}）` : ""}：请打开 meoo.com 确认`,
  };
}
