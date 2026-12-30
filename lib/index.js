// dsh-plan-strict：dsh-purge #63 的单补丁严格/软化开关
// 前置依赖：dsh-purge-community（未破甲时组件完全惰性）
import fs from "node:fs";
import { Service } from "@deepseek-ai/cordis";
import { targetFiles } from "./snapshots.js";
import { inspectTargets, executeSurgery } from "./strict-core.js";
import { planStrictRpc, parseClientRequest } from "./rpc-core.js";
import { detectAiBase, detectPurgeEnvironment, readFeatures, readStateFile, writeFeatures, prepareExpectedStrict, writeAiBaseCache } from "./detect.js";
import { selfHeal } from "./heal.js";
import { installHooks } from "./hooks.js";

export const name = "dsh-plan-strict";

/** 包版本：从 package.json 读，读不到回退常量（原实现硬编码 0.1.0 是错的）。 */
const FALLBACK_VERSION = "0.1.14";
function packageVersion() {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.version === "string" && parsed.version !== "") return parsed.version;
  } catch { /* fall through */ }
  return FALLBACK_VERSION;
}


function fileLabel(f) {
  const norm = String(f).replace(/\\/g, "/");
  if (norm.includes("dsh-base/")) return "base/cordis.patch.yml";
  if (norm.includes("/presets/ptc")) return "presets/ptc.patch.yml";
  if (norm.includes("/presets/standard")) return "presets/standard.patch.yml";
  if (norm.includes("/presets/cordis")) return "presets/cordis.patch.yml";
  return norm.split("/").pop();
}

export default class PlanStrict extends Service {
  // tools/post-execute 是 scope-filtered 事件（按 exec.agent 分发）；
  // 不注入 tools 时监听器所在的 fiber 取不到该 scope，事件一次都不会到达。
  static inject = ["tools", "systemPrompt", "sessionProjections", "llm"];


  constructor(ctx) {
    super(ctx, "planStrict");
    // 一切安装动作 best-effort：失败不影响服务注册（行被 dispose 的代价高于功能缺失）
    try {
      this.hookContext = ctx;
      this.refresh();
      if (this.env.installed && this.aiBase) writeAiBaseCache(this.aiBase);
      this.installRpc(ctx);
      this.installWebRoutes(ctx);
      void this.selfHeal().catch((e) => ctx.logger.warn("plan-strict: startup self-heal failed: " + String(e && e.message ? e.message : e)));
    } catch (error) {
      ctx.logger.error("plan-strict: install failed; service stays registered");
      ctx.logger.error(error);
    }
  }

  // Read fresh disk state on user refresh and every mutation. Missing prerequisite
  // never installs runtime hooks; already-mounted hooks consult runtimeEnabled().
  runtimeEnabled() {
    const aiBase = detectAiBase();
    if (!detectPurgeEnvironment(aiBase).installed) return false;
    const d = inspectTargets(targetFiles(aiBase));
    return d.runtimeValid;
  }

  refresh() {
    this.aiBase = detectAiBase();
    this.env = detectPurgeEnvironment(this.aiBase);
    this.diagnosis = inspectTargets(this.aiBase ? targetFiles(this.aiBase) : []);
    const active = this.env.installed && this.diagnosis.runtimeValid;
    if (!active) this.hooks?.reset();
    if (active && !this.hooks) {
      try { this.hooks = installHooks(this.hookContext, { enabled: () => this.runtimeEnabled() }); }
      catch (error) { this.hookContext.logger.warn("plan-strict: runtime hook installation failed: " + String(error)); }
    }
  }

  status() {
    this.refresh();
    const rows = this.diagnosis.rows.map(r => ({ ...r, file: fileLabel(r.file) }));
    const state = readStateFile();
    return {
      version: packageVersion(),
      purgeInstalled: this.env.installed,
      reason: this.env.reason || this.diagnosis.reason || undefined,
      writable: this.env.installed && this.diagnosis.ok,
      lastHeal: this.lastHeal || undefined,
      expectedStrict: state && typeof state.strict === "boolean" ? state.strict : null,
      features: readFeatures(),
      restartRequired: true,
      note: "plan-mode text loads at host start; toggle then restart DSH",
      files: rows,
    };
  }

  async set(strict) {
    this.refresh();
    if (!this.env.installed) return { ok: false, error: { code: "purge-not-installed", message: this.env.reason || "dsh-purge environment not detected", details: {} } };
    const transaction = executeSurgery(targetFiles(this.aiBase), strict ? "strict" : "soft", { prepare: () => prepareExpectedStrict(strict) });
    if (transaction.ok) this.hooks?.reset();
    return { ok: transaction.ok, value: { ...transaction, restartRequired: true } };
  }

  /**
   * 更新运行时功能的开关。文件写入立即生效（hooks 每次调用现读），无需重启。
   * @param {{ approvalNotice?: boolean, planGuard?: boolean, planReminder?: boolean }} patch
   */
  setFeatures(patch) {
    this.refresh();
    if (!this.env.installed || !this.diagnosis.ok) return { ok: false, error: { code: "precondition-unavailable", message: this.env.reason || this.diagnosis.reason, details: {} } };
    try {
      const features = writeFeatures(patch);
      this.hooks?.reset();
      return { ok: true, value: { features, restartRequired: false } };
    } catch (error) {
      return { ok: false, error: { code: "features-write-failed", message: String(error && error.message ? error.message : error), details: {} } };
    }
  }

  async selfHeal() {
    this.refresh();
    // A missing prerequisite remains read-only, including startup when there
    // is a persisted expectation. Keep current diagnostics for the status page.
    if (!this.env.installed) {
      this.lastHeal = { healed: [], refused: [], skipped: this.env.reason || "purge-not-installed" };
      return;
    }
    this.lastHeal = selfHeal(this.aiBase);
    if (!this.lastHeal.transaction?.ok && this.lastHeal.transaction) this.hookContext.logger.warn("plan-strict: startup self-heal refused: " + this.lastHeal.transaction.reason);
  }


  installRpc(ctx) {
    ctx.inject(["connection"], (scope) => scope.effect(() => {
      const handler = planStrictRpc({
        status: () => this.status(),
        set: (s) => this.set(s),
        features: () => readFeatures(),
        setFeatures: (patch) => this.setFeatures(patch),
      });
      const dispose = scope.connection.fetch.register({
        path: "/api/plugin-rpc/plan-strict",
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (request) => {
          try {
            const body = await request.json();
            const parsed = parseClientRequest(body);
            if (!parsed.ok) return Response.json({ type: "server-response", rpcId: "", result: parsed });
            const result = await handler(parsed.endpoint, parsed.payload);
            return Response.json({ type: "server-response", rpcId: parsed.rpcId, result });
          } catch {
            return new Response("Internal Server Error", { status: 500 });
          }
        },
      });
      return async () => { await dispose(); };
    }, "plan-strict: lifecycle-owned RPC"));
  }

  /** 面板用的 webServer 路由：GET /dsh-plan-strict/status、POST /dsh-plan-strict/set */
  installWebRoutes(ctx) {
    ctx.inject(["webServer"], (scope) => scope.effect(() => {
      const routes = [];
      const json = (response, status, data) => {
        response.statusCode = status;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(JSON.stringify(data));
      };
      const readBody = async (request) => {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > 64 * 1024) throw new Error("body too large");
          chunks.push(buf);
        }
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        return raw ? JSON.parse(raw) : {};
      };
      const reg = (spec, handler) => {
        try {
          routes.push(scope.webServer.register({ ...spec, handler: async (request, response) => handler(request, response) }));
        } catch (e) {
          ctx.logger.warn("plan-strict route failed: " + String(e && e.message ? e.message : e));
        }
      };
      reg({ path: "/dsh-plan-strict/status", methods: ["GET"] }, async (request, response) => json(response, 200, this.status()));
      reg({ path: "/dsh-plan-strict/setFeature", methods: ["POST"] }, async (request, response) => {
        let body = {};
        try { body = await readBody(request); }
        catch { return json(response, 400, { ok: false, error: { code: "bad-json", message: "invalid JSON body" } }); }
        const patch = body && typeof body === "object" && body.features && typeof body.features === "object" ? body.features : null;
        if (patch === null) return json(response, 400, { ok: false, error: { code: "invalid-request", message: "expected { features: { ... } }" } });
        const r2 = this.setFeatures(patch);
        json(response, r2.ok ? 200 : 500, r2);
      });
      reg({ path: "/dsh-plan-strict/set", methods: ["POST"] }, async (request, response) => {
        let body = {};
        try { body = await readBody(request); }
        catch { return json(response, 400, { ok: false, error: { code: "bad-json", message: "invalid JSON body" } }); }
        if (typeof body.strict !== "boolean") return json(response, 400, { ok: false, error: { code: "invalid-request", message: "expected { strict: boolean }" } });
        const r = await this.set(body.strict);
        json(response, r.ok ? 200 : 409, r);
      });
      return async () => { for (const d of routes) { try { await d(); } catch { /* ignore */ } } };
    }, "plan-strict: web routes"));
  }
}
