// Supermemory 云端双向同步（本 fork 新增，opt-in 默认关）。
//
// 设计要点（为什么这么做，而不是起一个独立守护进程 / 开机自启脚本）：
//   - 同步必须活在**插件进程内**——宿主启动即同步、宿主关闭即停，不额外拉起任何
//     常驻进程、不写启动文件夹、不弹控制台窗口，因此不会在用户工作时「忽然冒出来」。
//   - 复用 Antigravity 已登录的 Supermemory OAuth 凭证（credentials.json），走它
//     自带的 getAccessToken 刷新逻辑（带刷新锁），不把 API key 落进本插件配置。
//   - 失败一律 warn、绝不抛出：网络抖动、云端限流、凭证过期都不能反噬记忆主流程
//     （与 dream/summarize 的 fail-safe 口径一致）。
//   - 幂等：本地→云端用 `mneme_<id>` 作文档 id（upsert）；云端→本地按 sm_source
//     过滤，只收外部来源，且用 state 记录水位，重启不会重复导入。
//
// 两个方向：
//   本地 → 云端：遍历本地记忆（source !== 'supermemory'，避免把导入的再推回去），
//     按 updated_at 与 state 水位比较，变化者 POST /ns/<ns>/document 幂等 upsert。
//   云端 → 本地：POST /ns/<ns>/list/memories 分页取云端记忆，跳过本桥自己写的
//     （metadata.sm_source === 'dsh-mneme'），其余经 service.saveWithDedupe 落库。
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_LIST_PAGES = 60;
const OUR_SM_SOURCE = "dsh-mneme";

function expandHome(p) {
  if (typeof p !== "string") return p;
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRetry(url, opts, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, opts);
      // 429 / 5xx 视为可重试；退避带抖动，避免多并发同时撞闸。
      if (r.status === 429 || (r.status >= 500 && r.status < 600)) {
        last = new Error("HTTP " + r.status);
        await sleep(600 * (i + 1) + Math.random() * 400);
        continue;
      }
      return r;
    } catch (e) {
      last = e;
      await sleep(600 * (i + 1));
    }
  }
  throw last;
}

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, n) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function docContent(m) {
  const tags = Array.isArray(m.tags) ? m.tags.join(", ") : m.tags || "";
  return (
    `# [${m.type}] ${m.title || "(untitled)"}\n\n${m.content || ""}\n\n` +
    `mneme_type: ${m.type}\nimportance: ${m.importance ?? ""}\n` +
    (tags ? `tags: ${tags}\n` : "") +
    `mneme_id: ${m.id}\nupdated_at: ${m.updated_at || ""}\n`
  );
}

/**
 * 创建同步器。返回 { start, stop, runOnce, status }。
 * 惰性接线：只有 cfg.supermemorySync.enabled 为真时 index.js 才调用 create 并 start。
 */
export function createSupermemorySync({ service, config, logger, memoryDir }) {
  const cfg = config?.supermemorySync ?? {};
  const namespace = cfg.namespace || "tony_global";
  const apiBase = (cfg.apiBaseUrl || "https://api.supermemory.ai").replace(/\/+$/, "");
  const credentialsFile = expandHome(cfg.credentialsFile || "~/.supermemory-antigravity/credentials.json");
  const pluginLibDir = expandHome(cfg.pluginLibDir || "~/.gemini/config/plugins/supermemory/scripts/lib");
  const intervalMs = Math.max(60000, (Number(cfg.intervalMinutes) || 5) * 60000) || DEFAULT_INTERVAL_MS;
  const stateFile = join(memoryDir, "supermemory-sync-state.json");
  const log = (msg) => { try { logger?.warn?.(`[dsh-mneme] supermemory-sync: ${msg}`); } catch { /* 日志失败不反噬 */ } };

  let timer = null;
  let running = false;
  let stopped = false;
  let debounceTimer = null;

  function loadState() {
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf-8"));
      s.localToCloud ||= {};
      s.cloudToLocal ||= {};
      return s;
    } catch {
      return { localToCloud: {}, cloudToLocal: {}, lastRun: null };
    }
  }
  function saveState(s) {
    try {
      const tmp = stateFile + ".tmp";
      writeFileSync(tmp, JSON.stringify(s));
      renameSync(tmp, stateFile);
    } catch (e) {
      log("state save failed: " + String(e));
    }
  }

  // 复用 Antigravity 插件的 OAuth 刷新逻辑（同一套 token + 刷新锁，避免与我们各自
  // 刷新导致 refresh token 轮换冲突）。lib 不可用时降级为读 credentials.json 里的
  // accessToken（可能已过期，但至少尝试）。
  async function getToken() {
    try {
      const require = createRequire(import.meta.url);
      const auth = require(join(pluginLibDir, "auth.js"));
      if (typeof auth.getAccessToken === "function" && typeof auth.getOAuthConfig === "function") {
        const oauthCfg = auth.getOAuthConfig(apiBase, "https://mcp.supermemory.ai/mcp");
        return await auth.getAccessToken(oauthCfg, 15000);
      }
    } catch (e) {
      log("oauth helper unavailable, falling back to raw token: " + String(e));
    }
    const cred = JSON.parse(readFileSync(credentialsFile, "utf-8"));
    if (!cred.accessToken) throw new Error("no access token in " + credentialsFile);
    return cred.accessToken;
  }

  async function smList(path, token, body) {
    const r = await fetchRetry(`${apiBase}${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "x-sm-source": "dsh-mneme-bridge" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`POST ${path} ${r.status} ${t.slice(0, 160)}`);
    return JSON.parse(t);
  }
  async function smUpsertDocument(token, docId, content, metadata) {
    const r = await fetchRetry(`${apiBase}/ns/${namespace}/document`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "x-sm-source": "dsh-mneme-bridge" },
      body: JSON.stringify({ id: docId, content, metadata, taskType: "memory", dreaming: "dynamic" }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`upsert ${docId} ${r.status} ${t.slice(0, 160)}`);
    return JSON.parse(t);
  }

  async function pushLocal(token, state) {
    if (cfg.pushLocal === false) return { pushed: 0, failed: 0, skipped: true };
    const all = service.list({ limit: null });
    // 只推本地原生记忆；source=supermemory 的是从云端导入的，推回去会形成回声。
    const todo = all.filter((m) => {
      if (!m || !m.id || m.source === "supermemory") return false;
      const prev = state.localToCloud[m.id];
      return !prev || prev < (m.updated_at || "");
    });
    let pushed = 0, failed = 0;
    await pool(todo, CONCURRENCY, async (m) => {
      try {
        await smUpsertDocument(token, "mneme_" + m.id, docContent(m), {
          sm_source: OUR_SM_SOURCE,
          mneme_id: m.id,
          mneme_type: m.type,
          importance: String(m.importance ?? "")
        });
        state.localToCloud[m.id] = m.updated_at || new Date().toISOString();
        pushed++;
        if (pushed % 25 === 0) saveState(state);
      } catch (e) {
        failed++;
        log("push failed " + m.id + ": " + e.message);
      }
    });
    saveState(state);
    return { pushed, failed, total: all.length, pending: todo.length };
  }

  async function pullCloud(token, state) {
    if (cfg.pullCloud === false) return { imported: 0, failed: 0, skipped: true };
    let page = 1;
    const incoming = [];
    for (;;) {
      const res = await smList(`/ns/${namespace}/list/memories?page=${page}&limit=100`, token, {});
      const arr = res.memories || [];
      for (const m of arr) {
        if (!m || !m.memory || !m.id) continue;
        const src = m.metadata?.sm_source || "";
        if (src === OUR_SM_SOURCE || src === "dsh-mneme-bridge") continue; // 跳过自己的回声
        if (state.cloudToLocal[m.id]) continue;
        incoming.push(m);
      }
      if (!(res.pagination || {}).hasMore || page >= MAX_LIST_PAGES) break;
      page++;
    }
    let imported = 0, failed = 0;
    await pool(incoming, CONCURRENCY, async (m) => {
      try {
        const title = (m.memory || "").replace(/\s+/g, " ").slice(0, 80) || "supermemory import";
        // 走 saveWithDedupe 而非直插：与正常写入同一套去重/质量/镜像/审计路径。
        service.saveWithDedupe({
          type: "history",
          title,
          content: m.memory,
          importance: 3,
          tags: ["supermemory", "imported", m.metadata?.sm_source].filter(Boolean),
          source: "supermemory"
        });
        state.cloudToLocal[m.id] = new Date().toISOString();
        imported++;
        if (imported % 10 === 0) saveState(state);
      } catch (e) {
        failed++;
        log("pull failed " + m.id + ": " + e.message);
      }
    });
    saveState(state);
    return { imported, failed, pending: incoming.length };
  }

  async function runOnce(reason = "interval") {
    if (running || stopped) return { skipped: true };
    running = true;
    const state = loadState();
    try {
      const token = await getToken();
      const push = await pushLocal(token, state);
      const pull = await pullCloud(token, state);
      state.lastRun = new Date().toISOString();
      state.lastReason = reason;
      saveState(state);
      if (push.pushed || pull.imported || push.failed || pull.failed) {
        log(`run(${reason}) push=${push.pushed}/${push.failed}fail pull=${pull.imported}/${pull.failed}fail`);
      }
      return { push, pull, lastRun: state.lastRun };
    } catch (e) {
      log("run failed (" + reason + "): " + e.message);
      return { error: e.message };
    } finally {
      running = false;
    }
  }

  function scheduleWrite() {
    if (cfg.syncOnWrite === false || stopped) return;
    // 写后去抖：短时间内多次写入只触发一轮，避免频繁网络往返。
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runOnce("write").catch(() => {});
    }, 8000);
  }

  function start() {
    if (stopped) return;
    // 启动后延迟 15s 先跑一轮（避开宿主启动高峰），再按 interval 定时。
    timer = setTimeout(() => { runOnce("boot").catch(() => {}); }, 15000);
    const tick = setInterval(() => { runOnce("interval").catch(() => {}); }, intervalMs);
    timer = { boot: timer, tick };
    log(`enabled (ns=${namespace}, every ${Math.round(intervalMs / 60000)}min)`);
  }

  function stop() {
    stopped = true;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (timer) {
      if (timer.tick) clearInterval(timer.tick);
      if (timer.boot) clearTimeout(timer.boot);
      timer = null;
    }
  }

  function status() {
    const s = loadState();
    return {
      enabled: true,
      namespace,
      intervalMinutes: Math.round(intervalMs / 60000),
      lastRun: s.lastRun,
      lastReason: s.lastReason,
      localTracked: Object.keys(s.localToCloud).length,
      cloudTracked: Object.keys(s.cloudToLocal).length
    };
  }

  return { start, stop, runOnce, scheduleWrite, status };
}
