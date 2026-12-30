// dsh-plan-strict client: 左侧栏面板页（与 Purge 并列）+ 计划模式严格开关
// 无构建纯 JS，createElement 模式（学 dsh-breach / dsh-purge 先例）
window.__ModuleLoader__.load({ id: "dsh-plan-strict", factory: (require) => {
  var module = { exports: {} };
  var exports = module.exports;

  const react = require("react");
  const h = react.createElement;
  const { useState, useEffect, useCallback } = react;

  const name = "dsh-plan-strict";
  const inject = ["slots", "locale"];
  const NS = "panel.dsh-plan-strict";

  const zh = {
    nav: "计划模式",
    title: "计划模式严格",
    subtitle: "dsh-purge #63 单补丁开关 · 官方原文逐字节恢复",
    env: "破甲环境",
    envOk: "已检测（#63 已应用）",
    envNo: "未检测（组件不生效）",
    expected: "期望态",
    disk: "磁盘态",
    strict: "严格（官方原文）",
    soft: "软化（破甲）",
    unset: "未设置",
    loading: "读取中…",
    actionStrict: "切换到严格",
    actionSoft: "切换到软化",
    reload: "刷新",
    restartHint: "切换后需重启 DSH 生效（plan-mode 文本随宿主启动加载）",
    done: "已写入磁盘。重启 DSH 后生效。",
    failPrefix: "失败：",
    files: "目标文件",
    reason: "原因",
    note: "purge 点「应用」重打后，宿主重启时自动纠正回期望态",
    approval: "批准可见：exit_plan_mode 返回 approved=true 时会自动把「已批准」送进模型下一步（宿主侧强制，不依赖模型自觉）",
    features: "运行时功能开关",
    featApproval: "批准通知注入",
    featGuard: "计划模式守卫（激活态）",
    featReminder: "计划模式提醒（消息后 + 运行中）",
    featReminderHint: "激活时每条用户消息后追加一条 <system-reminder>；运行中首条 90 秒、之后每 180 秒补发一条，不限次",
    featHint: "改动立即生效，无需重启（宿主每一步现读）",
    featFailed: "开关写入失败："
  };
  const en = {
    nav: "Plan Mode",
    title: "Plan Mode Strict",
    subtitle: "Single-patch switch for dsh-purge #63 · byte-exact official restore",
    env: "Purge environment",
    envOk: "detected (#63 applied)",
    envNo: "not detected (component inert)",
    expected: "Expected",
    disk: "On disk",
    strict: "strict (official text)",
    soft: "soft (jailbreak)",
    unset: "unset",
    loading: "loading…",
    actionStrict: "Go strict",
    actionSoft: "Go soft",
    reload: "Reload",
    restartHint: "Restart DSH to load (plan-mode text is fixed at host start)",
    done: "Written to disk. Restart DSH to take effect.",
    failPrefix: "Failed: ",
    files: "Target files",
    reason: "Reason",
    note: "After purge re-applies, host restart self-heals back to the expected state",
    approval: "Approval visibility: an approved exit_plan_mode is forwarded into the model's next step by the host, not by the model",
    features: "Runtime features",
    featApproval: "Approval notice injection",
    featGuard: "Plan-mode guard (active only)",
    featReminder: "Plan-mode reminder (after user messages + during long runs)",
    featReminderHint: "While active: one <system-reminder> after each user message; during a long run the first timed reminder at 90s, then one every 180s, unlimited",
    featHint: "Takes effect immediately; no restart needed (read on every step)",
    featFailed: "Toggle write failed: "
  };

  function api(path, init) {
    return fetch(path, Object.assign({ cache: "no-store", credentials: "same-origin" }, init || {})).then((r) => r.json());
  }

  function stateLabel(t, st) {
    if (st === "strict") return t("strict");
    if (st === "soft") return t("soft");
    if (st === "mixed") return "mixed";
    if (st === "missing") return "missing";
    return st || "?";
  }

  function Page({ t } = {}) {
    const tr = t || ((k) => zh[k] || k);
    const [st, setSt] = useState(null);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState("");
    const load = useCallback(() => {
      api("/dsh-plan-strict/status").then(setSt).catch((e) => setSt({ error: String((e && e.message) || e) }));
    }, []);
    useEffect(load, [load]);

    const setFeature = (key, value) => {
      if (busy || !st?.writable) return
      setBusy(true)
      setNote("")
      api("/dsh-plan-strict/setFeature", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ features: { [key]: value } })
      })
        .then((d) => {
          if (d && d.ok) load()
          else setNote(tr("featFailed") + (d && d.error && d.error.message ? d.error.message : JSON.stringify(d)))
        })
        .catch((e) => setNote(tr("featFailed") + String((e && e.message) || e)))
        .finally(() => setBusy(false))
    }

    const toggle = (strict) => {
      if (busy || !st?.writable) return;
      setBusy(true);
      setNote("");
      api("/dsh-plan-strict/set", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ strict })
      })
        .then((d) => {
          setNote(d && d.ok ? tr("done") : tr("failPrefix") + (d && d.error && d.error.message ? d.error.message : JSON.stringify(d)));
          load();
        })
        .catch((e) => setNote(tr("failPrefix") + String((e && e.message) || e)))
        .finally(() => setBusy(false));
    };

    const card = { background: "var(--dsw-alias-bg-base, rgba(128,128,128,0.06))", border: "1px solid var(--dsw-alias-line-1, rgba(128,128,128,0.25))", borderRadius: 8, padding: "12px 14px", marginTop: 12 };
    const rowStyle = { display: "flex", gap: 12, alignItems: "baseline", marginTop: 6 };
    const kStyle = { minWidth: 96, opacity: 0.65 };
    const btn = { padding: "6px 14px", borderRadius: 6, cursor: "pointer" };

    const detected = Boolean(st && st.purgeInstalled);
    const enabled = Boolean(detected && st.writable);
    const files = (st && st.files) || [];
    const allStrict = files.length > 0 && files.every((f) => f.state === "strict" && f.reason !== "anchor_mismatch");
    const allSoft = files.length > 0 && files.every((f) => f.state === "soft" && f.reason !== "anchor_mismatch");
    const diskText = allStrict ? tr("strict") : allSoft ? tr("soft") : files.length ? "mixed/partial" : tr("loading");

    return h("div", { style: { padding: "18px", maxWidth: 680, margin: "0 auto" } },
      h("h2", { style: { margin: 0 } }, tr("title")),
      h("p", { style: { opacity: 0.7, margin: "6px 0 0" } }, tr("subtitle")),
      st === null ? h("p", { style: { marginTop: 16 } }, tr("loading")) : null,
      st && st.error ? h("p", { style: { marginTop: 16, color: "#c0392b" } }, st.error) : null,
      st && !st.error ? [
        h("div", { style: card },
          h("div", { style: rowStyle }, h("span", { style: kStyle }, tr("env")),
            h("b", null, detected ? "✓ " + tr("envOk") : "✗ " + tr("envNo")), st.reason ? h("span", null, tr("reason") + ": " + st.reason) : null),
          h("div", { style: rowStyle }, h("span", { style: kStyle }, tr("expected")),
            h("span", null, st.expectedStrict === null || st.expectedStrict === undefined ? tr("unset") : (st.expectedStrict ? tr("strict") : tr("soft")))),
          h("div", { style: rowStyle }, h("span", { style: kStyle }, tr("disk")), h("span", null, diskText))
        ),
        h("div", { style: card },
          h("div", { style: { fontWeight: 600 } }, tr("features")),
          [["approvalNotice", "featApproval"], ["planGuard", "featGuard"], ["planReminder", "featReminder"]].map(([key, label]) => {
            const on = (st.features && st.features[key]) !== false
            return h("label", { key, style: { display: "flex", alignItems: "center", gap: 8, marginTop: 8, cursor: enabled ? "pointer" : "default", opacity: enabled ? 1 : 0.5 } },
              h("input", {
                type: "checkbox",
                checked: on,
                disabled: !enabled || busy,
                onChange: (event) => setFeature(key, event.target.checked)
              }),
              h("span", null, tr(label)),
              key === "planReminder" ? h("span", { style: { opacity: 0.55, fontSize: 12 } }, tr("featReminderHint")) : null
            )
          }),
          h("p", { style: { opacity: 0.55, margin: "6px 0 0", fontSize: 13 } }, tr("featHint"))
        ),
        h("div", { style: { marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap" } },
          h("button", { style: btn, disabled: !enabled || busy, onClick: () => toggle(true) }, tr("actionStrict")),
          h("button", { style: btn, disabled: !enabled || busy, onClick: () => toggle(false) }, tr("actionSoft")),
          h("button", { style: btn, disabled: busy, onClick: load }, tr("reload"))
        ),
        note ? h("p", { style: { margin: "10px 0 0" } }, note) : null,
        h("p", { style: { opacity: 0.65, margin: "8px 0 0", fontSize: 13 } }, tr("restartHint")),
        h("p", { style: { opacity: 0.55, margin: "4px 0 0", fontSize: 13 } }, tr("note")),
        st.lastHeal?.transaction && !st.lastHeal.transaction.ok ? h("p", { style: { color: "#c0392b" } }, tr("failPrefix") + JSON.stringify(st.lastHeal.transaction)) : null,
        h("p", { style: { opacity: 0.55, margin: "4px 0 0", fontSize: 13 } }, tr("approval")),
        h("div", { style: card },
          h("div", { style: { fontWeight: 600 } }, tr("files") + " (" + files.length + ")"),
          h("ul", { style: { margin: "6px 0 0", paddingLeft: 18 } },
            files.map((f) => h("li", { key: f.file, style: { marginTop: 2 } },
              f.file + " — " + stateLabel(tr, f.state) + "（official " + (f.official === undefined ? "?" : f.official) + " / soft " + (f.soft === undefined ? "?" : f.soft) + "）" + (f.reason ? " — " + f.reason : "")))
          )
        )
      ] : null
    );
  }

  function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { zh, en }), "plan-strict locale");
    const t = ctx.locale.bind(NS);
    ctx.slots.inject("settings.section", () => ctx.slots.register(
      { name: "settings.section", id: "dsh-plan-strict", order: 10, label: () => t("nav"), locale: NS, inject: () => ({ t }) },
      Page
    ));
  }

  exports.name = name;
  exports.inject = inject;
  exports.apply = apply;
  return module.exports;
}});
