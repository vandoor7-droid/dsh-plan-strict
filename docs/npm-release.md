# npm 发布 Runbook — dsh-plan-strict

> 面向：维护者。目标：首发可复现、后续推 tag 即自动发布、失败可诊断可回滚。
> 事实基线：2026-12-09 实测（npm 11.12.1 / DSH 0.2.2-rc.5 宿主）。

## 0. 硬约束（踩过的坑）

| 约束 | 原因 | 做法 |
|---|---|---|
| 发布源必须是官方 registry | 本机全局 `.npmrc` 指向 `registry.npmmirror.com`（只读镜像，**不能发布**） | `package.json` 的 `publishConfig.registry` 已钉死 `https://registry.npmjs.org`；命令行仍建议显式 `--registry https://registry.npmjs.org` |
| 版本号 ↔ tag 必须对齐 | CI 第一步就断言 | tag `vX.Y.Z` ⟺ `package.json` 的 `version === X.Y.Z` |
| 账号 2FA 会拦写操作 | `npm publish` 返回 `EOTP` | 交互输入 OTP，或使用**勾选 bypass 2FA** 的 Granular Access Token |
| 包里必须带 `types.d.ts` | `types` 字段指向它，缺了就断类型 | 已在 `files` 清单（`npm pack --dry-run` 可见） |
| 内部工具不得入包 | `lab-verify.mjs` / `push-both.mjs` 是仓库工具 | `files` 收窄为 `scripts/plan-strict.mjs` |

## 1. 发布前闸门（本地，必跑）

```sh
npm test                        # 期望 54/54 pass
npm pack --dry-run              # 期望 19 files；必须含 types.d.ts；不得含 lab-verify.mjs / push-both.mjs
npm publish --dry-run --registry https://registry.npmjs.org
                                # 期望输出 Publishing to https://registry.npmjs.org/ ... public access (dry-run)
```

## 2. 首次发布（手动，一次性）

```sh
npm whoami --registry https://registry.npmjs.org      # 先确认登录的是哪个账号
npm publish --registry https://registry.npmjs.org --access public
# 若返回 EOTP：按提示输入 OTP；或改用 bypass-2FA 的 granular token：
#   npm publish --registry https://registry.npmjs.org --access public \
#     --//registry.npmjs.org/:_authToken=<TOKEN>
```

发布后核验（不要只看命令成功）：

```sh
npm view dsh-plan-strict version --registry https://registry.npmjs.org
npm view dsh-plan-strict dist-tags --registry https://registry.npmjs.org
```

## 3. 配置 Trusted Publisher（npmjs.com，一次性）

位置：包页 → **Settings** → **Trusted Publisher** → 选 **GitHub Actions**

| 字段 | 值 |
|---|---|
| Organization or user | `vandoor7-droid` |
| Repository | `dsh-plan-strict` |
| Workflow filename | `release.yml`（只写文件名，必须带 `.yml`） |
| Environment name | 留空 |
| Allowed actions | **必须勾选「npm publish」**（默认只允许 staged publish，不勾则 CI 发不出去） |

可选加固：Settings → Publishing access → *Require two-factor authentication and disallow tokens*。

> ⚠️ 前置：Trusted Publisher 只能在**包已存在**的页面配置 → 必须先完成第 2 步的首发。

## 4. 后续自动发布（推 tag）

两条远端（`origin`=GitHub 源、`gitee`=只读镜像），按 AGENTS.md 双远端规则：

```sh
# 1) 改版本号 + 写 CHANGELOG，提交
git add -A && git commit -m "chore: release vX.Y.Z"

# 2) 推 main 到两侧
node scripts/push-both.mjs

# 3) 打附注 tag 并两侧推送
git tag -a vX.Y.Z -m "dsh-plan-strict X.Y.Z"
node scripts/push-both.mjs --tags-only
```

推 tag 后 GitHub Actions 自动执行 `.github/workflows/release.yml`：
版本↔tag 断言 → `npm test` → 打包清单体检 → OIDC 预检 → **幂等闸门** → `npm publish --access public`（OIDC，零密钥）→ registry 核验 → 建 GitHub Release。

## 5. 失败处置

| 现象 | 判断 | 处置 |
|---|---|---|
| `EOTP` | 账号 2FA 要求一次性密码 | 交互输 OTP，或换 bypass-2FA token |
| `EPUBLISHCONFLICT` / 版本已存在 | 该版本号已发布过（不可覆盖） | 升版本号重发；不要试图重发同号 |
| 发布成功但 `dist-tags.latest` 仍旧 | CDN 传播滞后（实测可 >60s） | 工作流已内置 18×10s 等待 + 版本存在即放行；人工用 `npm view … dist-tags` 复核 |
| GitHub Release 创建 403 | 工作流缺 `contents: write` | 检查 `permissions:`（已给 `contents: write`） |
| tag 推送后跑绿但没发布 | 幂等闸门判定该版本已在 registry | 正常（说明该版本已由手动发布过）；跳过 publish 是有意设计 |
| 包内缺文件 | `files` 清单漏项 | 补 `files` 后升版本重发（已发布版本不可改） |

## 6. 回滚

| 阶段 | 命令 | 说明 |
|---|---|---|
| 发布后 72 小时内 | `npm unpublish dsh-plan-strict@X.Y.Z --force --registry https://registry.npmjs.org` | 超窗口后只能 `npm deprecate`，**不可删** |
| 仅想劝退使用者 | `npm deprecate dsh-plan-strict@X.Y.Z "原因"` | 保留版本、显示弃用警告 |
| tag 打错 | `git push origin :refs/tags/vX.Y.Z` + `git push gitee :refs/tags/vX.Y.Z` | 两侧都删 |
| 停用自动发布 | 删除 `.github/workflows/release.yml` | 已发布版本不受影响 |

## 7. 验收清单（发布后逐项核）

- [ ] `npm view dsh-plan-strict versions` 含目标版本
- [ ] `npm view dsh-plan-strict dist-tags` 的 `latest` 指向该版本
- [ ] 干净目录 `npm pack dsh-plan-strict@X.Y.Z` 内容含 `types.d.ts`、不含内部脚本
- [ ] Actions run 绿色（首次 OIDC 发布时看 `OIDC token issued` 日志）
- [ ] GitHub Release 存在且 notes 正常
- [ ] 双远端 `refs/heads/main` 与 `refs/tags/vX.Y.Z^{}` 的 **tree 一致**

## 8. 已验证记录（2026-12-09）

| 项 | 证据 |
|---|---|
| 首发 0.1.5 | shasum `d2d33babfafdae42abafda7a34f5c84d04fddb33`，19 文件 / 253394 bytes，`latest` 指向 0.1.5 |
| tag 触发路径 | run `48312110218`（v0.1.5）：版本断言/测试/打包体检/OIDC 预检/幂等闸门/registry 核验/Release 全 success；`npm publish` 按幂等闸门 **skipped**（该版本已存在） |
| 手动触发路径 | run `48312609869`（workflow_dispatch on main）：闸门全 success；`publish` / `registry 核验` / `Release` 三步 **skipped**（ref 非 tag） |
| 从 registry 安装 | 干净目录 `npm i dsh-plan-strict@0.1.5` → 必需文件 0 缺失、内部脚本 0 泄漏 |

> 经 GitHub API 创建 tag ref 时，tag 对象 SHA 与本地 `git tag` 不同（两侧 `^{}` 仍指向同一 commit）；
> 用 tree/`^{}` 判定内容一致，不要只比 tag 对象 SHA。
