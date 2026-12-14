import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { dsp7SeatsApi, type SeatDoctorModel } from "@/api/dsp7-seats";
import { useManagementAccess } from "@/hooks/useManagementAccess";

export function SeatDoctorModelSettings() {
  const { isInstanceAdmin,loading } = useManagementAccess();

  const [saved, setSaved] = useState<SeatDoctorModel | null>(null);
  const [endpoint, setEndpoint] = useState(""),
    [model, setModel] = useState(""),
    [token, setToken] = useState("");
  const [clearKey, setClearKey] = useState(false),
    [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState("");
  useEffect(()=>{
    if (!isInstanceAdmin) return;
    let current=true;
    setBusy(true);
    dsp7SeatsApi.doctorModel().then(value=>{if(current) populate(value);}).catch(e=>{if(current) setFeedback(e instanceof Error?e.message:"加载失败");}).finally(()=>{if(current)setBusy(false);});
    return ()=>{current=false;};
  },[isInstanceAdmin]);
  if(!isInstanceAdmin) return <p>{loading ? "正在读取权限…" : "问诊模型配置需要实例管理员权限。"}</p>;
  function populate(value: SeatDoctorModel) {
    setSaved(value);
    setEndpoint(value.endpoint);
    setModel(value.model);
    setToken("");
    setClearKey(false);
  }
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setFeedback("");
    try {
      await work();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "请求失败");
    } finally {
      setBusy(false);
    }
  }
  const dirty =
    !saved ||
    endpoint !== saved.endpoint ||
    model !== saved.model ||
    !!token ||
    clearKey;
  return (
    <div className="space-y-2">
        <section
          aria-label="问诊模型配置"
          className="space-y-3 rounded-md border border-border p-3"
        >
          <h2 className="text-sm font-semibold">席位 AI 问诊模型</h2>
          <p className="text-sm text-muted-foreground">所有组织的席位共用此模型，保存后从下一轮问诊生效。</p>
          {saved && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  populate(
                    await dsp7SeatsApi.saveDoctorModel({
                      endpoint,
                      model,
                      apiKey: token || undefined,
                      clearKey,
                      revision: saved.revision,
                    }),
                  );
                  setFeedback("配置已保存，下轮问诊生效。");
                });
              }}
            >
              <label className="block">
                Chat Completions 完整地址
                <input
                  className="block w-full rounded-md border border-input p-2"
                  type="url"
                  required
                  value={endpoint}
                  placeholder="https://gateway.example/v1/chat/completions"
                  onChange={(e) => setEndpoint(e.target.value)}
                />
              </label>
              <label className="block">
                模型名
                <input
                  className="block w-full rounded-md border border-input p-2"
                  required
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </label>
              <label className="block">
                API 密钥
                <input
                  className="block w-full rounded-md border border-input p-2"
                  type="password"
                  autoComplete="new-password"
                  value={token}
                  disabled={clearKey}
                  placeholder={
                    saved.hasKey ? "已配置，留空保留" : "无鉴权网关可留空"
                  }
                  onChange={(e) => setToken(e.target.value)}
                />
              </label>
              {saved.hasKey && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={clearKey}
                    onChange={(e) => {
                      setClearKey(e.target.checked);
                      setToken("");
                    }}
                  />
                  不使用密钥
                </label>
              )}
              <div className="flex flex-wrap justify-between gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || dirty || !saved.model}
                  onClick={() =>
                    void run(async () => {
                      setFeedback(
                        (await dsp7SeatsApi.testDoctorModel()).message,
                      );
                    })
                  }
                >
                  测试已保存的连接
                </Button>
                <Button type="submit" disabled={busy || !dirty}>
                  保存模型配置
                </Button>
              </div>
            </form>
          )}
          {busy && <p role="status">正在处理…</p>}
          {feedback && <p role="status">{feedback}</p>}
        </section>
    </div>
  );
}
