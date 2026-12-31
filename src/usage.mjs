// 积分用量：控制面 GET /open/v1/cli-compat/account/points（只读、不消耗积分）。
import { getPoints, MeooError } from "./meoo.mjs";
import { num, pickText, scalar } from "./util.mjs";

export function formatAmount(value) {
  if (!Number.isFinite(value)) return "";
  return Math.abs(value - Math.round(value)) < 0.005
    ? String(Math.round(value))
    : value.toFixed(2);
}

/** 解析 points 响应（兼容已拆包与再包一层 data 的形态）。 */
export function parsePoints(data) {
  const root =
    data && typeof data === "object" && data.account && typeof data.account === "object"
      ? data
      : data?.data && typeof data.data.account === "object"
        ? data.data
        : data || {};
  const account = root.account && typeof root.account === "object" ? root.account : {};
  const available = num(account.availableBalance);
  const consumed = num(account.totalConsumed);
  const frozen = num(account.frozenBalance);

  const grants = [];
  for (const grant of Array.isArray(root.activeGrants) ? root.activeGrants : []) {
    if (!grant || typeof grant !== "object") continue;
    const sourceType = scalar(grant.sourceType ?? grant.source);
    const sourceName = String(pickText(grant, ["sourceTypeName"]) || "").slice(0, 40);
    const details = Array.isArray(grant.grantDetails) && grant.grantDetails.length ? grant.grantDetails : [grant];
    for (const detail of details) {
      if (!detail || typeof detail !== "object") continue;
      const remaining = num(detail.remainingAmount);
      if (remaining === null || remaining <= 0) continue;
      const expires = pickText(detail, ["expiresDate", "expireDate"]);
      grants.push({
        sourceType,
        sourceName,
        remaining,
        expiresDate: expires.length >= 10 ? expires.slice(0, 10) : null,
      });
      if (grants.length >= 50) break;
    }
    if (grants.length >= 50) break;
  }
  const nextExpiry = grants
    .map((g) => g.expiresDate)
    .filter(Boolean)
    .sort()[0] || null;

  return {
    available: available !== null && available >= 0 ? available : null,
    consumed: consumed !== null && consumed >= 0 ? consumed : null,
    frozen: frozen !== null && frozen >= 0 ? frozen : null,
    grants,
    nextExpiry,
  };
}

/** 取用量并转成 Magpie auth.usage 的返回形状。 */
export async function fetchUsage({ apiKey, project = "", name = "", signal }) {
  const data = await getPoints(apiKey, project, { signal });
  const parsed = parsePoints(data);
  if (parsed.available === null && parsed.consumed === null && parsed.frozen === null) {
    throw new MeooError("Meoo 积分接口未返回可识别的余额读数，不能把未知余额显示为零", {
      status: 502,
      code: "meoo_upstream",
    });
  }

  const windows = [];
  if (parsed.available !== null) {
    // 钱包型窗口：只给余额（不参与「占比」路由排序）
    windows.push({ name: "积分", balance: parsed.available, unit: "积分" });
  }
  if (parsed.consumed !== null) {
    // 没写 used 的窗口是纯文本（不参与路由）
    windows.push({
      name: "累计消耗",
      display: `${formatAmount(parsed.consumed)} 积分`,
      aside: true,
    });
  }
  if (parsed.nextExpiry) {
    windows.push({ name: "最早到期", display: parsed.nextExpiry, aside: true });
  }

  return {
    plan: "Meoo 秒悟",
    ...(name ? { user: name } : {}),
    windows,
  };
}
