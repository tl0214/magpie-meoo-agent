// Meoo 项目（urlId）解析与恢复。
// Agent OpenAPI 的路径参数 project_id 就是项目 urlId（如 my-app）。
import { createProject, isFrozen, listProjects, MeooError } from "./meoo.mjs";

const projectCache = new Map(); // apiKey -> {at, projects}
const creating = new Map(); // apiKey -> Promise（避免并发重复建项目）
const TTL_MS = 30_000;

export function clearProjectCache(apiKey) {
  if (apiKey) projectCache.delete(apiKey);
  else projectCache.clear();
}

async function cachedProjects(apiKey, { force = false, signal } = {}) {
  const hit = projectCache.get(apiKey);
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.projects;
  const projects = await listProjects(apiKey, { signal });
  projectCache.set(apiKey, { at: Date.now(), projects });
  return projects;
}

function createOnce(apiKey, signal) {
  const running = creating.get(apiKey);
  if (running) return running;
  const p = createProject(apiKey, { signal }).finally(() => {
    if (creating.get(apiKey) === p) creating.delete(apiKey);
  });
  creating.set(apiKey, p);
  return p;
}

function firstActive(projects, exclude = "") {
  const bad = String(exclude || "").toLowerCase();
  return (
    projects.find(
      (p) => !isFrozen(p) && p.urlId && p.urlId.toLowerCase() !== bad,
    )?.urlId ?? ""
  );
}

/** 登录时解析项目：显式填写 > 身份默认 > 首个非冻结项目 > 自动创建。 */
export async function resolveForLogin(apiKey, { explicit = "", identityProject = "", signal } = {}) {
  if (explicit) return explicit;
  if (identityProject) return identityProject;
  const projects = await listProjects(apiKey, { signal });
  const active = projects.filter((p) => !isFrozen(p) && p.urlId);
  if (active.length) return active[0].urlId;
  const created = await createOnce(apiKey, signal);
  clearProjectCache(apiKey);
  return created;
}

/**
 * 每次对话前从项目列表解析当前可用项目：
 * 保存的 projectUrlId 仍可用（未冻结）则复用；否则取首个非冻结项目；都没有则新建。
 */
export async function resolveForChat({ apiKey, stored = "", signal } = {}) {
  const projects = await cachedProjects(apiKey, { signal });
  let projectId = "";
  if (stored) {
    const hit = projects.find(
      (p) => p.urlId.toLowerCase() === String(stored).toLowerCase() && !isFrozen(p),
    );
    if (hit) projectId = hit.urlId;
  }
  if (!projectId) projectId = firstActive(projects);
  if (!projectId) {
    projectId = await createOnce(apiKey, signal);
    clearProjectCache(apiKey);
  }
  return {
    projectId,
    changed: String(projectId).toLowerCase() !== String(stored || "").toLowerCase(),
  };
}

/** 当前项目被冻结 / 被删除时：切到活跃项目（排除坏项目），没有就新建。 */
export async function recoverProject({ apiKey, badProject, signal } = {}) {
  clearProjectCache(apiKey);
  const projects = await listProjects(apiKey, { signal }).catch(() => []);
  let projectId = firstActive(projects, badProject);
  if (!projectId) {
    projectId = await createOnce(apiKey, signal);
    const latest = await listProjects(apiKey, { signal }).catch(() => []);
    const created = latest.find((p) => p.urlId.toLowerCase() === String(projectId).toLowerCase());
    if (created && isFrozen(created)) {
      throw new MeooError(
        "Meoo 自动创建的新项目仍处于冻结状态，请到 meoo.com 工作台解冻项目后再试",
        { status: 503, code: "meoo_project_frozen" },
      );
    }
  }
  clearProjectCache(apiKey);
  return projectId;
}

/** 项目列表可读且当前项目已不在列表里 → 视为已被删除/清理。 */
export async function isProjectMissing(apiKey, projectId, { signal } = {}) {
  try {
    const projects = await listProjects(apiKey, { signal });
    return !projects.some((p) => p.urlId.toLowerCase() === String(projectId).toLowerCase());
  } catch {
    return false;
  }
}

/** 403 时核对项目是否冻结，给出可读原因。 */
export async function frozenNotice(apiKey, projectId, { signal } = {}) {
  let projects;
  try {
    projects = await listProjects(apiKey, { signal });
  } catch {
    return null;
  }
  const project = projects.find(
    (p) => p.urlId.toLowerCase() === String(projectId).toLowerCase(),
  );
  if (!project || !isFrozen(project)) return null;
  const label =
    !project.name || project.name === project.urlId
      ? `（${project.urlId}）`
      : `「${project.name}」（${project.urlId}）`;
  return `Meoo 应用${label}已被冻结，当前无法对话。请打开 https://meoo.com 工作台，点击该应用的「解冻」（账号有可用解冻额度时即可恢复），然后重试。此问题不是 API Key 或协议问题，无需重新登录`;
}
