import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { DeliveryExtensionCatalogItem, DeliveryExtensionRunView, DeliveryTemplateDefinition } from "@paperclipai/shared";
import { deliveryTemplatesApi } from "@/api/delivery-templates";
import { deliveryWorkflowApi } from "@/api/delivery-workflows";
import { Button } from "@/components/ui/button";
import { newDeliveryRequestId } from "@/lib/delivery-request-id";
import { Input } from "@/components/ui/input";

type Bindings = NonNullable<DeliveryTemplateDefinition["extensions"]>;

export function DeliveryExtensionSettings({ companyId, projectId, bindings, onChange }: {
  companyId: string; projectId?: string; bindings: Bindings; onChange: (items: Bindings) => void;
}) {
  const catalog = useQuery({
    queryKey: ["delivery-extension-catalog", companyId, projectId],
    queryFn: () => deliveryTemplatesApi.extensions(companyId, projectId),
  });
  const grant = useMutation({
    mutationFn: (item: DeliveryExtensionCatalogItem) => deliveryTemplatesApi.grant(companyId, {
      pluginId: item.pluginId, contributionKey: item.contributionKey, expectedRevision: item.revision,
      digest: item.digest!, enabled: !item.enabled, projectId,
    }),
    onSuccess: () => catalog.refetch(),
  });
  function add(item: DeliveryExtensionCatalogItem) {
    const id = newDeliveryRequestId().slice(0, 8);
    onChange([...bindings, { bindingId: "ext-" + id, pluginId: item.pluginId, contributionKey: item.contributionKey,
      kind: item.kind, anchor: "beforeAcceptance", scope: "workflow", config: {} }]);
  }
  return <details>
    <summary>验收前插件扩展（{bindings.length}）</summary>
    {catalog.isLoading && <p>正在读取插件…</p>}
    {catalog.isError && <p role="alert">{catalog.error.message}</p>}
    {catalog.data?.length === 0 && <p>当前没有就绪的交付链插件。</p>}
    {catalog.data?.map(item => <div key={item.pluginId + "/" + item.contributionKey}>
      <span>{item.pluginId} / {item.contributionKey} · {item.version}{item.available === false ? "（不可用）" : ""} · {item.kind === "check" ? "必需检查" : "交付证据"}</span>{" "}
      <Button type="button" variant="outline" disabled={!item.digest || grant.isPending || (!item.enabled && item.available === false)}
        onClick={() => grant.mutate(item)}>{item.enabled ? "撤销授权" : "授权此范围"}</Button>{" "}
      {item.enabled && item.available !== false && <Button type="button" variant="outline" onClick={() => add(item)}>添加到模板</Button>}
    </div>)}
    {grant.isError && <p role="alert">{grant.error.message}</p>}
    {bindings.map((binding, i) => <fieldset key={binding.bindingId}>
      <legend>{binding.pluginId} / {binding.contributionKey}</legend>
      <label>插件参数（JSON 对象）
        <textarea defaultValue={JSON.stringify(binding.config, null, 2)} onChange={event => {
          const field = event.currentTarget;
          try {
            const config = JSON.parse(field.value);
            if (!config || Array.isArray(config) || typeof config !== "object") throw new Error();
            field.setCustomValidity("");
            onChange(bindings.map((b, index) => index === i ? { ...b, config } : b));
          } catch {
            field.setCustomValidity("请填写有效的 JSON 对象");
            field.reportValidity();
          }
        }}/>
      </label>
      <label>组织连接标识（选填）<Input value={binding.connectionRef ?? ""} onChange={e =>
        onChange(bindings.map((b, index) => index === i ? { ...b, connectionRef: e.target.value || undefined } : b))}/></label>
      <Button type="button" variant="outline" onClick={() => onChange(bindings.filter(b => b.bindingId !== binding.bindingId))}>移除绑定</Button>
    </fieldset>)}
  </details>;
}

const stateNames: Record<string, string> = {
  blocked: "等待核对", queued: "待执行", waiting: "待回执", running: "执行中", passed: "通过", failed: "未通过",
  collected: "已采集", unavailable: "证据缺失", superseded: "已失效", error: "调用异常",
};

export function DeliveryExtensionResults({ companyId, workflowId, canManage }: {
  companyId: string; workflowId: string; canManage: boolean;
}) {
  const query = useQuery({
    queryKey: ["delivery-extension-runs", companyId, workflowId],
    queryFn: () => deliveryWorkflowApi.extensions(companyId, workflowId),
    refetchInterval: 5000,
  });
  const [reason, setReason] = useState("");
  const retry = useMutation({
    mutationFn: (run: DeliveryExtensionRunView) => deliveryWorkflowApi.retryExtension(companyId, workflowId, run.id, {
      expectedInputDigest: run.inputDigest, requestId: newDeliveryRequestId(), reason: reason.trim(),
    }),
    onSuccess: () => { setReason(""); void query.refetch(); },
  });
  return <section>
    <h3>验收前插件扩展</h3>
    {query.isError && <p role="alert">{query.error.message}</p>}
    {query.data?.length === 0 && <p>等待交付材料或插件就绪。</p>}
    {query.data?.map(run => <div key={run.id}>
      <p>{run.bindingId} · {run.subjectKey} · {run.version} · 第 {run.generation} 次 · {stateNames[run.state] ?? run.state} {run.message}</p>
      {run.result && "evidence" in run.result && run.result.evidence.map((e, i) => <p key={i}>
        {e.url ? <a href={e.url} target="_blank" rel="noreferrer">{e.source} / {e.objectId}</a> : e.source + " / " + e.objectId} · {e.version} · <time dateTime={e.observedAt}>{new Date(e.observedAt).toLocaleString()}</time>
      </p>)}
      {canManage && run.canRetry && <Button type="button" variant="outline"
        disabled={!reason.trim() || retry.isPending} onClick={() => retry.mutate(run)}>重新检查</Button>}
    </div>)}
    {canManage && query.data?.some(r => r.canRetry) &&
      <label>重检原因<Input value={reason} maxLength={1000} onChange={e => setReason(e.target.value)}/></label>}
    {retry.isError && <p role="alert">{retry.error.message}</p>}
  </section>;
}
