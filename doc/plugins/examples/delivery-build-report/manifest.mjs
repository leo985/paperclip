const contribution = {
  protocolVersion: 1,
  anchors: ["beforeAcceptance"],
  inputContract: "build-artifact/v1",
  configSchema: {
    type: "object",
    properties: { reportService: { type: "string", format: "uri" } },
    required: ["reportService"],
    additionalProperties: false,
  },
};

export default {
  id: "example.delivery-build-report",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "构建质量报告",
  description: "读取已归档的构建质量结论和证据。",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["http.outbound", "delivery.checks.provide", "delivery.evidence.provide"],
  entrypoints: { worker: "./worker.mjs" },
  deliveryExtensions: [
    { ...contribution, key: "build-report", kind: "evidence" },
    { ...contribution, key: "build-check", kind: "check" },
  ],
};
