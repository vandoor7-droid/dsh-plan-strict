# AGENTS.md — dsh-plan-strict 操作说明

- 本插件的主干：dsh-purge #63 的 strict/soft 可逆切换（按官方清单 3/4 个目标 × 3 句）；运行时另有宿主侧批准通知注入、计划模式守卫行、计划模式动态提醒（0.1.11 新增）。
- 快照权威来源：dsh-purge-community 1.9.3 / 1.8.15 的补丁表（2026-12-19 与 1.7.30/1.7.20 逐字核对一致）；官方基线锚定 DSH 0.4.0-rc.1（历史基线见 HOST_BASELINES） 的官方 npm tarball（哈希在 lib/snapshots.js）。基线是官方原文，不等于已装文件（#43 等其它补丁会改同一文件）。DSH 升级导致锚点漂移时组件拒绝写入并报 anchor_mismatch——先更新快照再操作。
- 語義：purge 面板的补丁计数会把 #63 显示为未应用/pending（56/57），属预期。
- 生效：切换后必须重启 DSH；旧会话同样走新文本（插件实例为进程级）。
- 自愈：state.json 是期望态真源；宿主启动时 selfHeal 对齐磁盘。
- 未破甲（purge 未装或 #63 未打）时插件完全惰性。
- lab 验证（发版前置）：V1 前置依赖置灰 / V2 逐字节 / V3 旧会话 / V4 apply 自愈 / V5 漂移拒绝 / V6 无头浏览器视觉复检 / V7 CLI 等效。
- 运行时开关（features，缺省全开、即时生效）：`approvalNotice` 批准通知注入 / `planGuard` 计划模式守卫行（system prompt，紧跟 PLAN_POLICY）/ `planReminder` 计划模式动态提醒。
- 动态提醒（0.1.11，`lib/plan-reminder.js` + `hooks.js:installPlanReminder`）：只在 `agent/pre-step` 步间注入 `plugin:plan-strict` 的 `<system-reminder>`，无后台定时器、无硬拦截。A. 每条 `source.kind==='user'` 的用户消息被认领的那一步，紧跟在消息后插入一条（插件注入不触发）。B. 同一轮内无用户消息的后续步骤按墙钟节流：距上次提醒满 90 秒发第一条 timed，之后每 180 秒一条、不限次数；新轮重置为 90 秒，用户新消息即时提醒并重置；单次请求超时只在下一步补一条并重置。提醒与守卫共用 `resolvePlanActive`（livePlanMode 镜像优先、投影兜底），退出后不再新增但历史保留至压缩清理。

## 双远端同步规则（2026-12-05 固化）

- **源头是 GitHub**（`origin` = vandoor7-droid/dsh-plan-strict）；**Gitee 是只读镜像**（`gitee` = vandoor2/dsh-plan-strict，public）。
- 每次改动按同一顺序推：先 `origin`，再 `gitee`。**禁止只推一侧**——镜像落后比没有镜像更糟。
- 发版时 tag 必须两侧都推（附注 tag，不用轻量 tag），并回查两侧 `refs/tags/<tag>^{}` 指向**同一个 commit**。
- 镜像侧不单独产生提交：任何提交先在 GitHub 侧成立，再同步过去；若两侧分叉，以 `origin` 为准对齐镜像。
- 一步到位（推 main + tags 并自动核对）：`node scripts/push-both.mjs`；只推 tag：`node scripts/push-both.mjs --tags-only`。
- 该脚本在任一侧推送失败或两侧 refs 不一致时**非零退出**，不要忽略退出码。

### 同步判定的基准是 tree，不是 commit SHA

- 「两侧内容一致」看的是 **tree 哈希**（只由文件内容与结构决定），不是 commit SHA。
  commit SHA 把 author/committer/message 的字节编码也算进去，同一个改动走不同通道会得到不同 SHA：
  GitHub 的 Git Data API 创建 commit 时会剥掉 message 末尾的换行，导致同内容不同 SHA
  （2026-12-05 实例：本地/Gitee `8e6f8ab` vs GitHub `0d8ef4c`，tree 同为 `18130e64…`）。
- `scripts/push-both.mjs` 因此先比 SHA，不同再比 tree；tree 相同就跳过该侧推送，
  避免非 fast-forward 误报为失败。
- `github.com:443` 不可达而 `api.github.com` 可用时，`git push` 会失败。此时用
  Git Data API（blobs → tree(base_tree) → commit → ref）推送，并核对生成的 tree 与本地一致；
  commit SHA 可以不同，内容必须相同。
