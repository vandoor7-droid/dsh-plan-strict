// 清单守卫：dsh.client.inject 里的包必须在运行中的 DSH 安装里真实存在。
// 背景：DSH 0.3.0-rc.1 移除了 @deepseek-ai/dsh-client-runtime；客户端加载器对
// 不存在的 inject 项静默跳过（client-modules/src/client/system.ts:433-436），
// 所以陈旧声明不会报错、只会一直躺着——这条测试把它变成可发现的失败。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { detectAiBase } from "../lib/detect.js";
import { BASELINE_SHA256 } from "../lib/snapshots.js";

const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const inject = manifest.dsh?.client?.inject ?? [];

// 已随 DSH 0.3.0-rc.1 移除、不得再出现在 inject 里的包。
const REMOVED = ["@deepseek-ai/dsh-client-runtime"];

test("dsh.client.inject 不含已在 0.3.0-rc.1 移除的包", () => {
  for (const name of REMOVED) {
    assert.ok(!inject.includes(name), `inject 仍声明已移除的包：${name}`);
  }
});

test("dsh.client.inject 每个包在运行中的 DSH 安装里存在", (t) => {
  const aiBase = detectAiBase();
  if (aiBase === null) {
    t.skip("未定位到 DSH 安装（CI 等无宿主环境）");
    return;
  }
  assert.ok(inject.length > 0, "inject 清单为空");
  for (const name of inject) {
    // detectAiBase() 返回的就是 .../node_modules/@deepseek-ai 目录本身
    // （looksLikeAiBase 以 <aiBase>/dsh-base/cordis.patch.yml 判定），
    // 所以这里要去掉包名里的 scope 再拼，否则会拼出 @deepseek-ai/@deepseek-ai/...
    const dir = path.join(aiBase, name.replace(/^@deepseek-ai\//, ""));
    assert.ok(
      fs.existsSync(path.join(dir, "package.json")),
      `inject 声明的包在宿主里不存在：${name}`,
    );
  }
});

test("BASELINE_SHA256 的 dsh-base 基线为 DSH 0.3.0-rc.4 官方 tarball 哈希", () => {
  assert.equal(
    BASELINE_SHA256["dsh-base/cordis.patch.yml"],
    "846FDEE7E4847B661D906FDD6FC08C0D267BDADE2826DA06679A91C91AD7E3FB",
  );
});

test("BASELINE_SHA256 每项都是 64 位大写十六进制", () => {
  const entries = Object.entries(BASELINE_SHA256);
  assert.ok(entries.length > 0, "BASELINE_SHA256 为空");
  for (const [key, value] of entries) {
    assert.match(String(value), /^[0-9A-F]{64}$/, `${key} 的基线哈希格式不对`);
  }
});

test("client manifest uses the host-owned slots service without declaring an unnecessary slots module", () => {
  const source = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(!inject.includes("@deepseek-ai/dsh-client-ui-slots"), "legacy host does not ship that standalone module");
  assert.match(source, /const inject = \["slots", "locale"\]/);
  assert.doesNotMatch(source, /require\(["']@deepseek-ai\/dsh-client-ui-slots["']\)/);
});