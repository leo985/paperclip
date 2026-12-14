import { describe, expect, it } from "vitest";
import type { DeliveryStageRecord } from "@paperclipai/shared";
import { testedArtifactVersion } from "../services/delivery-extension-runs.js";
import { assertValidPluginConfigSchema, validateInstanceConfig } from "../services/plugin-config-validator.js";

describe("delivery extension review regressions", () => {
  it("never uses a Jira material fingerprint as the tested build", () => {
    const stage = { priorCompletion: { source: "jira", version: "jira:QA-1:abc" } } as DeliveryStageRecord;
    expect(testedArtifactVersion(stage)).toBe("");
    expect(testedArtifactVersion({ ...stage, manualDelivery: {version: "build-2", artifactReferences: []} })).toBe("build-2");
  });
  it("rejects async validators before calling them", () => {
    const schema = { $async: true, type: "object", required: ["report"] };
    expect(() => assertValidPluginConfigSchema(schema)).toThrow(/async/i);
    expect(() => validateInstanceConfig({}, schema)).toThrow(/async/i);
  });
});
