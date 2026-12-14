import { independentDeliveryNodeKey, type DeliveryIndependentNode, type DeliveryStageRecord } from "@paperclipai/shared";
import { conflict } from "../errors.js";

type GraphNode = Pick<DeliveryStageRecord, "taskId" | "stage" | "parentKey" | "dependsOn" | "nodeType" | "intent" | "reviewWorkKeys">;

/** Compile the same anchors for previews and persisted graphs, after native dependencies are wired. */
export function compileIndependentDeliveryNodes(
  nativeNodes: GraphNode[],
  definitions: DeliveryIndependentNode[],
) {
  if (!definitions.length) return [];
  const native = nativeNodes.filter(node => node.nodeType !== "extension");
  const coding = native.filter(node => node.stage === "coding" && !node.intent && !node.reviewWorkKeys?.length);
  if (!coding.length) throw conflict("独立办理节点找不到下游编码工单");
  const scopes = new Set(coding.map(node => node.parentKey));
  return [...scopes].flatMap(parentKey => definitions.map(definition => {
    const dependsOn = native.filter(node => node.parentKey === parentKey && node.stage === definition.afterStage);
    if (!dependsOn.length) throw conflict((parentKey ?? "当前交付链") + " 的独立办理节点缺少前置设计或评审");
    const downstream = coding.filter(node => node.parentKey === parentKey);
    return {
      key: independentDeliveryNodeKey(parentKey, definition.nodeKey),
      parentKey,
      definition,
      dependsOn: dependsOn.map(node => node.taskId),
      downstream,
    };
  }));
}

export function wireIndependentDeliveryNodes(
  compiled: ReturnType<typeof compileIndependentDeliveryNodes>,
  ids: Map<string, string>,
) {
  for (const node of compiled) {
    const taskId = ids.get(node.key);
    if (!taskId) throw conflict("独立办理节点缺少实例标识");
    for (const downstream of node.downstream) {
      downstream.dependsOn = [...(downstream.dependsOn ?? []), taskId];
    }
  }
}
