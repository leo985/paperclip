import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { type DeliveryExtensionInvocation } from "@paperclipai/shared";
import { createPluginWorkerHandle } from "../services/plugin-worker-manager.js";
import { pluginManifestValidator } from "../services/plugin-manifest-validator.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";

it("runs the distributable build-report worker through its real SDK and JSON-RPC transport", async () => {
  const sample = fileURLToPath(new URL("../../../doc/plugins/examples/delivery-build-report/", import.meta.url));
  const root = await mkdtemp(fileURLToPath(new URL("../../node_modules/.delivery-report-", import.meta.url)));
  try {
    await cp(sample, root, {recursive: true});
    await build({entryPoints: [path.join(root, "worker.mjs")], outfile: path.join(root, "worker.mjs"),
      allowOverwrite: true, platform: "node", format: "esm", bundle: true, target: "node22",
      banner: { js: 'import {createRequire as __makeRequire} from "node:module";const require=__makeRequire(import.meta.url);' } });
    const manifest = pluginManifestValidator().parseOrThrow((await import(pathToFileURL(path.join(root, "manifest.mjs")).href)).default);
    const scope = randomUUID();
    let status = 202;
    let observed = "r2";
    const worker = createPluginWorkerHandle(randomUUID(), {
      execArgv: ["--import", import.meta.resolve("tsx")],
      manifest, config: {}, apiVersion: 1, instanceInfo: { hostVersion: "1.0", instanceId: "test" },
      entrypointPath: path.join(root, "worker.mjs"), deliveryBundle: {root, digest: distributionBundleDigest(root)},
      hostHandlers: { "http.fetch": async ({url}, context) => {
        expect(context?.invocationScope?.companyId).toBe(scope);
        expect(new URL(url).searchParams.get("issue")).toBe("QA-5");
        return {status, statusText: "Test", headers: {}, body: JSON.stringify({ issue: "QA-5", version: observed,
          status: "passed", id: "report-2", reportVersion: "report-v1", observedAt: new Date().toISOString(), url: "https://ci.example/report/2" })};
      } },
    });
    try {
      await worker.start();
      const input: DeliveryExtensionInvocation = {
        protocolVersion: 1, phase: "start", kind: "check", companyId: scope, projectId: randomUUID(), workflowId: randomUUID(),
        bindingId: "quality", contributionKey: "build-check", operationId: randomUUID(), runId: randomUUID(),
        inputDigest: "a".repeat(64), artifact: {source: "functional-test", id: "QA-5", version: "r2"},
        config: {reportService: "https://ci.example/lookup"}, deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      };
      await expect(worker.call("evaluateDeliveryExtension", input)).resolves.toMatchObject({status: "pending", externalOperationId: input.operationId});
      const poll = {...input, phase: "poll" as const, externalOperationId: input.operationId};
      status = 200;
      await expect(worker.call("evaluateDeliveryExtension", poll)).resolves.toMatchObject({status: "passed", observedVersion: "r2"});
      await expect(worker.call("evaluateDeliveryExtension", {...input, kind: "evidence", contributionKey: "build-report"}))
        .resolves.toMatchObject({status: "collected", evidence: [{objectId: "report-2"}]});
      observed = "r1";
      await expect(worker.call("evaluateDeliveryExtension", poll)).rejects.toThrow(/本次构建/);
    } finally { await worker.stop(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

it("refuses to start a delivery artifact that depends on an ambient SDK", async () => {
  const sample = fileURLToPath(new URL("../../../doc/plugins/examples/delivery-build-report/", import.meta.url));
  const root = await mkdtemp(fileURLToPath(new URL("../../node_modules/.delivery-ambient-", import.meta.url)));
  try {
    await cp(sample, root, { recursive: true });
    const manifest = pluginManifestValidator().parseOrThrow((await import(pathToFileURL(path.join(root, "manifest.mjs")).href)).default);
    const handle = createPluginWorkerHandle(randomUUID(), { manifest, apiVersion: 1, config: {}, hostHandlers: {},
      execArgv: ["--import", import.meta.resolve("tsx")], instanceInfo: {hostVersion: "1", instanceId: "test"},
      entrypointPath: path.join(root, "worker.mjs"), deliveryBundle: {root, digest: distributionBundleDigest(root)} });
    try { await expect(handle.start()).rejects.toThrow(); } finally { await handle.stop(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});
