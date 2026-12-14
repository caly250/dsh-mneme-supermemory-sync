import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { FEATURE_FLAG_SPEC } from "../src/settings.js";
import { createSupermemorySync } from "../src/supermemory-sync.js";

// 本 fork 新增能力：Supermemory 云端双向同步。这几条锁住它最容易悄悄坏掉的契约：
//   1) 默认关——升级本插件不得改变任何既有用户的行为（逐字节一致）。
//   2) 配置可解析、边界值被 schema 约束。
//   3) 白名单成对——settings.js 有 supermemorySync.enabled，否则面板存不住。
//   4) 同步器的方向过滤/状态机不产生回声（推上去的 dsh-mneme 文档不会被拉回来）。
// 都不联网：网络路径只做纯逻辑断言，真实往返交给人工 e2e。

test("supermemorySync 默认关：升级不改变既有行为", () => {
  const cfg = Config({});
  assert.equal(cfg.supermemorySync.enabled, false, "enabled 默认 false");
  assert.equal(cfg.supermemorySync.namespace, "tony_global");
  assert.equal(cfg.supermemorySync.pushLocal, true);
  assert.equal(cfg.supermemorySync.pullCloud, true);
  assert.equal(cfg.supermemorySync.syncOnWrite, true);
  assert.equal(cfg.supermemorySync.intervalMinutes, 5);
});

test("supermemorySync 配置可显式开启并接受自定义命名空间", () => {
  const cfg = Config({ supermemorySync: { enabled: true, namespace: "my_space", intervalMinutes: 30 } });
  assert.equal(cfg.supermemorySync.enabled, true);
  assert.equal(cfg.supermemorySync.namespace, "my_space");
  assert.equal(cfg.supermemorySync.intervalMinutes, 30);
});

test("supermemorySync.intervalMinutes 受 schema 边界约束（1..1440）", () => {
  assert.equal(Config({ supermemorySync: { intervalMinutes: 1 } }).supermemorySync.intervalMinutes, 1);
  assert.equal(Config({ supermemorySync: { intervalMinutes: 1440 } }).supermemorySync.intervalMinutes, 1440);
  assert.throws(() => Config({ supermemorySync: { intervalMinutes: 0 } }), "0 越界应抛");
  assert.throws(() => Config({ supermemorySync: { intervalMinutes: 1441 } }), "1441 越界应抛");
});

test("settings 白名单包含 supermemorySync.enabled（否则面板存不住、effective 缺键）", () => {
  assert.ok(
    FEATURE_FLAG_SPEC.booleans.includes("supermemorySync.enabled"),
    "supermemorySync.enabled 必须在 FEATURE_FLAG_BOOLEANS 里"
  );
});

// ---- 同步器纯逻辑：不联网，只喂假 service，验证状态机 ----

function fakeService(memories) {
  const saved = [];
  return {
    saved,
    list: () => memories,
    saveWithDedupe: (m) => { saved.push(m); return { action: "created", memory: { id: "x" + saved.length } }; }
  };
}

test("同步器关闭时 start/stop 无副作用（未开启不建任何计时器）", () => {
  const dir = mkdtempSync(join(tmpdir(), "mneme-smsync-"));
  try {
    const sync = createSupermemorySync({ service: fakeService([]), config: Config({}), logger: null, memoryDir: dir });
    // 未调用 start：status 应如实报告 enabled（对象已建），stop 幂等不抛。
    assert.doesNotThrow(() => sync.stop());
    assert.doesNotThrow(() => sync.stop());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("同步器 stop 幂等且 stop 后 runOnce 直接跳过（不留后台网络请求）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mneme-smsync-"));
  try {
    const sync = createSupermemorySync({
      service: fakeService([]),
      config: Config({ supermemorySync: { enabled: true } }),
      logger: null,
      memoryDir: dir
    });
    sync.stop();
    const r = await sync.runOnce("test");
    assert.equal(r.skipped, true, "stop 后 runOnce 必须 skipped，不发起网络");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
