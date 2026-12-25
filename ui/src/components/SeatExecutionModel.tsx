import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SeatModelSettings, SeatModelSave } from "@paperclipai/shared";
import { dsp7SeatsApi, type RegisteredSeat } from "@/api/dsp7-seats";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const status = {
  none: "尚未测试",
  pending: "等待席位连接模型服务，最多两分钟",
  valid: "连接成功，模型服务已响应",
  authentication: "认证失败，请核对密钥和认证方式",
  rejected: "模型服务拒绝请求，请核对地址、模型权限和额度",
  network: "席位无法连接模型服务，请检查网络和地址",
  protocol: "响应不符合 Messages 接口格式",
  timeout: "测试超时，请确认席位在线后重试",
};
const selectClass = "rounded-md border border-input bg-background p-2 text-sm";
type Props = { companyId: string; seat: RegisteredSeat };

export function SeatExecutionModel({companyId,seat}:Props) {
  const cache = useQueryClient();
  const queryKey = ["seat-execution-model",companyId,seat.agentId];
  const query = useQuery({
    queryKey, queryFn: () => dsp7SeatsApi.modelSettings(companyId,seat.agentId),
    refetchInterval: q => q.state.data?.checkStatus === "pending" ? 3000 : false,
    refetchOnWindowFocus:false,
  });
  const [message,setMessage] = useState("");
  async function update(input: SeatModelSave | number) {
    setMessage("");
    await cache.cancelQueries({queryKey});
    const saved = typeof input === "number"
      ? await dsp7SeatsApi.testModel(companyId,seat.agentId,input)
      : await dsp7SeatsApi.saveModel(companyId,seat.agentId,input);
    await cache.cancelQueries({queryKey});
    cache.setQueryData(queryKey,saved);
    if (typeof input !== "number") {
      setMessage("已保存，下次新任务生效");
      void cache.invalidateQueries({queryKey:["dsp7-registered-seats",companyId]});
    }
  }
  return <section aria-label="执行模型" className="space-y-3 rounded-md border border-border p-3">
    <h3 className="font-medium">执行模型 · {seat.name}</h3>
    {seat.presence?.modelError && <p role="alert">{seat.presence.modelError}</p>}
    {query.isError && <p role="alert">读取配置失败 <Button variant="outline" onClick={()=>void query.refetch()}>刷新</Button></p>}
    {query.isPending && <p>正在读取模型配置…</p>}
    {query.data && <ModelForm key={query.data.revision} saved={query.data} update={update}
      reload={()=>{setMessage("");void query.refetch();}}
      supported={!!seat.presence?.capabilities?.includes("seat-model-v1")}/>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}

function ModelForm({saved,update,reload,supported}:{
  saved: SeatModelSettings; update:(value:SeatModelSave | number)=>Promise<void>; reload:()=>void; supported:boolean;
}) {
  const deep = saved.runtime === "deepseek";
  const [custom,setCustom] = useState(saved.mode === "custom");
  const [baseUrl,setUrl] = useState(saved.baseUrl ?? (deep ? "https://api.deepseek.com/anthropic" : "https://api.anthropic.com"));
  const [model,setModel] = useState(saved.model ?? (deep ? "deepseek-v4-flash" : ""));
  const [effort,setEffort] = useState(saved.effort ?? "");
  const [key,setKey] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const needsKey = !saved.hasKey || saved.baseUrl !== baseUrl.trim().replace(/\/+$/,"");
  const dirty = custom !== (saved.mode === "custom") || (custom &&
    (baseUrl !== saved.baseUrl || model !== saved.model || effort !== (saved.effort ?? "") || !!key));
  async function submit(check:boolean) {
    setError(""); setBusy(true);
    const expectedRevision = saved.revision;
    try {
      await update(check ? expectedRevision : custom ? {mode:"custom",expectedRevision,baseUrl,model,
        ...(key.trim() ? {apiKey:key.trim()} : {}), ...(effort ? {effort:effort as SeatModelSettings["effort"]} : {})}
        : {mode:"local",expectedRevision});
      setKey("");
    } catch (e) { setError(e instanceof Error ? e.message : "模型配置操作失败"); }
    finally { setBusy(false); }
  }
  return <fieldset className="space-y-3 text-sm" disabled={busy}>
    <p>{deep ? "DeepSeek Harness" : "Claude Code"} · {saved.mode==="local" ? "沿用本机配置" : saved.model} · 版本 {saved.revision}</p>
    {!supported && <p>请更新接入桥并等待席位上线，再启用独立模型。</p>}
    <label className="flex items-center gap-2"><input type="checkbox" checked={custom} disabled={!supported && !custom}
      onChange={e=>{setCustom(e.target.checked);setKey("");}}/>为此席位单独配置模型</label>
    {custom ? <>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1">模型服务地址<Input type="url" value={baseUrl} onChange={e=>setUrl(e.target.value)}/></label>
        <label className="space-y-1">模型名称<Input value={model} onChange={e=>setModel(e.target.value)}/></label>
        <label className="flex flex-col gap-1">推理强度<select className={selectClass} value={effort} onChange={e=>setEffort(e.target.value)}>
          <option value="">模型默认</option>{(deep ? ["high","max"] : ["low","medium","high","max"]).map(v=><option key={v}>{v}</option>)}
        </select></label>
      </div>
      <label className="block space-y-1">API Key<Input type="password" autoComplete="new-password" value={key}
        placeholder={needsKey?"请填写密钥":"已加密保存，留空保留"} onChange={e=>setKey(e.target.value)}/></label>
      <p className="text-muted-foreground">填写兼容 Messages 的基础地址，不含 /v1/messages。更换地址需重新填写密钥。{!deep && "此处的模型与推理强度优先于 Claude 启动参数。"}</p>
      {baseUrl.startsWith("http:") && <p role="alert">此地址使用明文 HTTP，建议改用 HTTPS 保护密钥。</p>}
      <p className="text-muted-foreground">测试会从该席位发送一次简短请求，可能产生少量费用。</p>
      {saved.mode==="custom" && <p role="status">{status[saved.checkStatus]} {saved.checkedAt && new Date(saved.checkedAt).toLocaleString()}</p>}
    </> : <p className="text-muted-foreground">沿用本机模型及原启动参数。{saved.hasKey && "保存后会清除平台上此席位的独立密钥。"}运行中的会话不受影响。{deep && "接入时跳过本机密钥的席位须先保存独立模型才能接单。"}</p>}
    {error && <p role="alert" className="text-destructive">{error} <Button variant="outline" onClick={reload}>重新读取</Button></p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="outline" disabled={!custom || !supported || dirty || saved.checkStatus==="pending"} onClick={()=>void submit(true)}>测试连接</Button>
      <Button type="button" disabled={!dirty || (custom && (!supported || !model.trim() || !baseUrl.trim() || (needsKey && !key.trim())))} onClick={()=>void submit(false)}>保存执行模型</Button>
    </div>
  </fieldset>;
}
