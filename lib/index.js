// dsh-plan-strict：dsh-purge #63 的单补丁严格/软化开关
// 前置依赖：dsh-purge-community（未破甲时组件完全惰性）
import fs from "node:fs";
import path from "node:path";
import { Service } from "@deepseek-ai/cordis";
import { targetFiles } from "./snapshots.js";
import { detectState, surgery } from "./strict-core.js";
import { planStrictRpc, parseClientRequest } from "./rpc-core.js";
import { detectAiBase, detectPurgeEnvironment, readFeatures, readStateFile, writeFeatures, writeExpectedStrict, writeAiBaseCache } from "./detect.js";
import { selfHeal } from "./heal.js";
import { installApprovalInjection, installApprovalNotice, installPlanGuard, installPlanReminder } from "./hooks.js";

export const name = "dsh-plan-strict";

/** 包版本：从 package.json 读，读不到回退常量（原实现硬编码 0.1.0 是错的）。 */
const FALLBACK_VERSION = "0.1.2";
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
      this.aiBase = detectAiBase();
      if (this.aiBase) writeAiBaseCache(this.aiBase);
      this.env = detectPurgeEnvironment(this.aiBase);
      installApprovalNotice(ctx);
      installApprovalInjection(ctx);
      installPlanGuard(ctx);
      installPlanReminder(ctx);
      this.installRpc(ctx);
      this.installWebRoutes(ctx);
      void this.selfHeal().catch((e) => ctx.logger.warn("plan-strict: startup self-heal failed: " + String(e && e.message ? e.message : e)));
    } catch (error) {
      ctx.logger.error("plan-strict: install failed; service stays registered");
      ctx.logger.error(error);
    }
  }

  status() {
    const files = this.aiBase ? targetFiles(this.aiBase) : [];
    const rows = files.map((f) => {
      const label = fileLabel(f);
      try { return { file: label, ...detectState(fs.readFileSync(f, "utf8")) }; }
      catch { return { file: label, state: "missing" }; }
    });
    const state = readStateFile();
    return {
      version: packageVersion(),
      purgeInstalled: this.env.installed,
      reason: this.env.reason || undefined,
      expectedStrict: state && typeof state.strict === "boolean" ? state.strict : null,
      features: readFeatures(),
      restartRequired: true,
      note: "plan-mode text loads at host start; toggle then restart DSH",
      files: rows,
    };
  }

  async set(strict) {
    this.env = detectPurgeEnvironment(this.aiBase);
    if (!this.env.installed) return { ok: false, error: { code: "purge-not-installed", message: "dsh-purge environment not detected", details: {} } };
    const files = targetFiles(this.aiBase);
    const results = [];
    for (const f of files) {
      try { results.push(surgery(f, strict ? "strict" : "soft")); }
      catch (e) { results.push({ ok: false, file: f, reason: "io_error", message: String(e && e.message ? e.message : e) }); }
    }
    const okAll = results.every((r) => r.ok);
    if (okAll) writeExpectedStrict(strict);
    return { ok: okAll, value: { results, restartRequired: true } };
  }

  /**
   * 更新运行时功能的开关。文件写入立即生效（hooks 每次调用现读），无需重启。
   * @param {{ approvalNotice?: boolean, planGuard?: boolean, planReminder?: boolean }} patch
   */
  setFeatures(patch) {
    try {
      return { ok: true, value: { features: writeFeatures(patch), restartRequired: false } };
    } catch (error) {
      return { ok: false, error: { code: "features-write-failed", message: String(error && error.message ? error.message : error), details: {} } };
    }
  }

  async selfHeal() {
    if (!this.env.installed) return;
    selfHeal(this.aiBase);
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
