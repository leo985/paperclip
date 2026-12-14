import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { deliveryReviewDigest, type DeliveryStageRecord } from "@paperclipai/shared";
import { api } from "@/api/client";
import { deliveryWorkflowApi } from "@/api/delivery-workflows";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Person = { account: string; label: string };
type Options = { completed: boolean; quality: string[]; round: string[]; people: Person[] };
const field = "w-full rounded-md border border-border bg-background p-2 text-sm";

function PeoplePicker({ label, name, endpoint, suggested }: {
  label: string; name: string; endpoint: string; suggested: Person[];
}) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Person[]>([]);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const results = useQuery({
    queryKey: ["jira-review-people", endpoint, query],
    queryFn: ({signal}) => api.get<{people: Person[]}>(endpoint + "&q=" + encodeURIComponent(query), {signal}),
    enabled: Boolean(query), retry: false,
  });
  const matches = search.trim() ? (query === search.trim() ? results.data?.people ?? [] : []) : suggested;
  const choices = [...selected, ...matches.filter(p => !selected.some(item => item.account === p.account))];
  return <fieldset className="space-y-1"><legend>{label}</legend>
    <Input aria-label={'搜索' + label} placeholder="搜索姓名或 Jira 账号" value={search} onChange={e => setSearch(e.target.value)} />
    {choices.map(person => <label key={person.account} className="flex items-center gap-2">
      <input type="checkbox" name={name} value={person.account} checked={selected.some(p => p.account === person.account)}
        onChange={e => setSelected(e.target.checked ? [...selected, person] : selected.filter(p => p.account !== person.account))} />
      {person.label}（{person.account}）
    </label>)}
    {query && results.isError && <p role="alert">{results.error.message}</p>}
    {query && results.isFetching && <p role="status">正在查找人员…</p>}
    {query && query === search.trim() && results.isSuccess && !matches.length && <p>未找到匹配人员</p>}
  </fieldset>;
}

export function SeatJiraReview({companyId, flowId, stage, refresh}: {
  companyId: string; flowId: string; stage: DeliveryStageRecord; refresh: () => void;
}) {
  const endpoint = "/companies/" + companyId + "/delivery-workflows/" + flowId + "/review-options?taskId=" + encodeURIComponent(stage.taskId);
  const options = useQuery({
    queryKey: ["jira-review-options", endpoint, deliveryReviewDigest(stage)],
    queryFn: ({signal}) => api.get<Options>(endpoint, {signal}), retry: false,
  });
  const [hours, setHours] = useState("");
  const [note, setNote] = useState("");
  const submit = useMutation({
    mutationFn: (form: FormData) => {
      const value = (key: string) => String(form.get(key) ?? "").trim() || undefined;
      const accounts = (key: string) => form.getAll(key).map(String);
      const effort = value(hours === "custom" ? "customHours" : "hours");
      return deliveryWorkflowApi.review(companyId, flowId, {
        taskId: stage.taskId, digest: deliveryReviewDigest(stage), decision: value("decision"), note: value("note"),
        jiraReview: {hours: effort ? Number(effort) : undefined,
          attendees: accounts("attendees").length ? accounts("attendees") : undefined,
          reviewed: accounts("reviewed").length ? accounts("reviewed") : undefined,
          quality: value("quality"), round: value("round")},
      });
    }, onSuccess: refresh,
  });
  const denied = options.error && "status" in options.error && options.error.status === 403;
  const viewer = useQuery({
    queryKey: ["jira-review-viewer", companyId, flowId, stage.taskId],
    queryFn: ({signal}) => api.get<{user?: {id: string; name: string}} | null>("/auth/get-session", {signal, cache: "no-store"}),
    enabled: Boolean(denied), retry: false,
  });
  if (denied && viewer.data?.user && viewer.data.user.id !== stage.reviewerUserId) {
    return <p role="status" className="rounded-md border border-border p-3 text-sm">
      当前登录账号为 {viewer.data.user.name}。请指定评审人使用本人的 Paperclip 账号打开此节点。
      可在右上角「个人菜单」退出登录，或在无痕窗口登录评审账号。
    </p>;
  }
  return <form className="space-y-3 rounded-md border border-border p-3" onSubmit={event=>{
    event.preventDefault(); submit.mutate(new FormData(event.currentTarget));
  }}>
    <p className="font-medium">评审 {stage.jiraKey}</p>
    <label className="block">评审结论<select name="decision" className={field} required defaultValue="">
      <option value="" disabled>请选择</option><option value="approve">通过</option><option value="reject">退回修改</option>
    </select></label>
    <label className="block">常用评审意见<select className={field} value="" onChange={e=>setNote(e.target.value)}>
      <option value="" disabled>选择意见或在下方填写</option>
      {["通过", "已核验交付材料，同意通过", "请修改后重新提交评审"].map(v=><option key={v}>{v}</option>)}
    </select></label>
    <label className="block">评审意见<textarea name="note" required maxLength={2000} className={field} value={note} onChange={e=>setNote(e.target.value)} /></label>
    {options.isPending && <p role="status">正在读取 Jira 评审字段…</p>}
    {options.isError && <p role="alert">{options.error.message} <button type="button" onClick={()=>void options.refetch()}>重新读取</button></p>}
    {options.data?.completed && <p>Jira 已有完成记录，提交后将核验签署人和结论，无需再填 Jira 字段。</p>}
    {options.data && !options.data.completed && <fieldset className="grid gap-2"><legend>Jira 评审字段</legend>
      <label>实际工作量（小时）<select name="hours" className={field} value={hours} onChange={e=>setHours(e.target.value)}>
        <option value="">请选择</option>{[0,0.25,0.5,1,1.5,2,3,4,6,8].map(v=><option key={v}>{v}</option>)}<option value="custom">其他工时</option>
      </select></label>
      {hours === "custom" && <label>其他工时（小时）<Input name="customHours" type="number" min="0" step="any" required /></label>}
      {(["quality","round"] as const).map(key=><label key={key}>{key === "quality" ? "质量评价" : "评审次数"}
        <select name={key} className={field} defaultValue=""><option value="">请选择</option>
          {options.data![key].map(v=><option key={v}>{v}</option>)}
        </select></label>)}
      <PeoplePicker name="reviewed" label="被评审人员" endpoint={endpoint} suggested={options.data.people} />
      <PeoplePicker name="attendees" label="评审参会人员" endpoint={endpoint} suggested={options.data.people} />
    </fieldset>}
    {submit.isError && <p role="alert">{submit.error.message}</p>}
    <Button type="submit" disabled={submit.isPending || !options.data}>{submit.isPending ? "正在同步 Jira…" : "提交评审并同步 Jira"}</Button>
  </form>;
}
