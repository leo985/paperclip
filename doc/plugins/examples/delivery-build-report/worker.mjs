import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";

let http;

export const plugin = definePlugin({
  async setup(ctx) {
    http = ctx.http;
  },

  async onEvaluateDeliveryExtension(input) {
    const url = new URL(input.config.reportService);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("请使用不含凭据的 HTTP(S) 报告服务地址");
    }
    url.searchParams.set("issue", input.artifact.id);
    url.searchParams.set("version", input.artifact.version);
    const response = await http.fetch(url.href, { method: "GET" });
    if (response.status === 404 || response.status === 202) {
      if (input.kind === "evidence") return { status: "unavailable", summary: "报告尚未归档" };
      return { status: "pending", externalOperationId: input.operationId, pollAfterSeconds: 30 };
    }
    if (!response.ok) throw new Error("报告服务暂时不可用");
    const report = await response.json();
    if (report.issue !== input.artifact.id || report.version !== input.artifact.version ||
        !["passed", "failed"].includes(report.status)) throw new Error("报告与本次构建不匹配");
    const evidence = [{ source: "ci", objectId: report.id, version: report.reportVersion, artifactVersion: report.version,
      observedAt: report.observedAt, url: report.url }];
    const summary = report.status === "passed" ? "构建检查通过" : "构建检查未通过";
    return input.kind === "evidence" ? { status: "collected", evidence, summary } :
      { status: report.status, observedVersion: report.version, evidence, summary };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
