import { z } from "zod";

export const DELIVERY_EXTENSION_CAPABILITIES = {
  check: "delivery.checks.provide",
  evidence: "delivery.evidence.provide",
} as const;

export const deliveryExtensionKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const deliveryExtensionKindSchema = z.enum(["check", "evidence"]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().trim().min(1).max(500);

export const deliveryExtensionBindingSchema = z.object({
  bindingId: deliveryExtensionKeySchema,
  pluginId: z.string().max(200).regex(/^[a-z0-9][a-z0-9._-]*$/),
  contributionKey: deliveryExtensionKeySchema,
  kind: deliveryExtensionKindSchema,
  anchor: z.literal("beforeAcceptance"),
  scope: z.literal("workflow"),
  config: z.record(z.string(), z.json()),
  connectionRef: identifier.optional(),
}).strict();
export type DeliveryExtensionBinding = z.infer<typeof deliveryExtensionBindingSchema>;

const invocationFields = {
  protocolVersion: z.literal(1),
  runId: z.string().uuid(),
  operationId: z.string().uuid(),
  companyId: z.string().uuid(),
  projectId: z.string().uuid(),
  workflowId: z.string().uuid(),
  bindingId: deliveryExtensionKeySchema,
  contributionKey: deliveryExtensionKeySchema,
  inputDigest: digest,
  artifact: z.object({
    source: identifier,
    id: identifier,
    version: identifier,
  }).strict(),
  config: deliveryExtensionBindingSchema.shape.config,
  connectionRef: identifier.optional(),
  deadlineAt: z.iso.datetime(),
};

export const deliveryExtensionInvocationSchema = z.discriminatedUnion("phase", [
  z.object({
    ...invocationFields,
    kind: deliveryExtensionKindSchema,
    phase: z.literal("start"),
  }).strict(),
  z.object({
    ...invocationFields,
    kind: z.literal("check"),
    phase: z.literal("poll"),
    externalOperationId: identifier,
  }).strict(),
]);
export type DeliveryExtensionInvocation = z.infer<typeof deliveryExtensionInvocationSchema>;

export const deliveryExtensionEvidenceSchema = z.object({
  source: identifier,
  objectId: identifier,
  artifactVersion: identifier,
  version: identifier,
  observedAt: z.iso.datetime(),
  url: z.string().max(2000).url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  }, "Evidence URL must use HTTP(S) without credentials").optional(),
}).strict();
export type DeliveryExtensionEvidence = z.infer<typeof deliveryExtensionEvidenceSchema>;

const summary = z.string().trim().min(1).max(1000);
const evidence = z.array(deliveryExtensionEvidenceSchema).max(20);

export const deliveryExtensionCheckResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["passed", "failed"]),
    observedVersion: identifier,
    evidence: evidence.min(1),
    summary,
  }).strict(),
  z.object({
    status: z.literal("pending"),
    externalOperationId: identifier,
    pollAfterSeconds: z.number().int().min(1).max(3600),
  }).strict(),
]);
export type DeliveryExtensionCheckResult = z.infer<typeof deliveryExtensionCheckResultSchema>;

export const deliveryExtensionEvidenceResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("collected"), evidence: evidence.min(1), summary }).strict(),
  z.object({ status: z.literal("unavailable"), summary }).strict(),
]);
export type DeliveryExtensionEvidenceResult = z.infer<typeof deliveryExtensionEvidenceResultSchema>;
export type DeliveryExtensionResult = DeliveryExtensionCheckResult | DeliveryExtensionEvidenceResult;

export function parseDeliveryExtensionResult(invocation: DeliveryExtensionInvocation, result: unknown): DeliveryExtensionResult {
  if (invocation.kind === "evidence") {
    const parsed = deliveryExtensionEvidenceResultSchema.parse(result);
    if (parsed.status === "collected") assertEvidenceVersion(parsed.evidence, invocation.artifact.version);
    return parsed;
  }
  const parsed = deliveryExtensionCheckResultSchema.parse(result);
  if (parsed.status === "pending" && invocation.phase === "poll" &&
      parsed.externalOperationId !== invocation.externalOperationId) {
    throw new Error("Delivery extension poll changed its external operation ID");
  }
  if (parsed.status !== "pending" && parsed.observedVersion !== invocation.artifact.version) {
    throw new Error("Delivery extension result does not match the requested artifact version");
  }
  if (parsed.status !== "pending") assertEvidenceVersion(parsed.evidence, invocation.artifact.version);
  return parsed;
}

function assertEvidenceVersion(items: DeliveryExtensionEvidence[], artifactVersion: string): void {
  if (items.some(item => item.artifactVersion !== artifactVersion)) {
    throw new Error("Delivery extension evidence does not match the requested artifact version");
  }
}

export interface DeliveryExtensionCatalogItem {
  pluginId: string;
  contributionKey: string;
  kind: DeliveryExtensionBinding["kind"];
  version: string;
  digest: string | null;
  enabled: boolean;
  available: boolean;
  revision: number;
  configSchema: Record<string, unknown>;
}

export interface DeliveryExtensionRunView {
  id: string;
  bindingId: string;
  subjectKey: string;
  version: string;
  inputDigest: string;
  state: string;
  generation: number;
  canRetry: boolean;
  message: string | null;
  result: DeliveryExtensionResult | null;
}
