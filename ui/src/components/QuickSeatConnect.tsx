import { SeatOwnerSelect } from "@/components/SeatOwnerSelect";
import { useState } from "react";
import { copyTextToClipboard } from "@/lib/clipboard";
import { dsp7SeatsApi } from "@/api/dsp7-seats";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
const shellQuote=(s:string)=>"'"+s.replace(/'/g,"'\\''")+"'";
const powershellQuote=(s:string)=>"'"+s.replace(/'/g,"''")+"'";
export function QuickSeatConnect({companyId}:{companyId:string}) {
 const [runtimeKind,setRuntimeKind]=useState<"claude"|"deepseek">("claude");
 const deepseek=runtimeKind==="deepseek";
 const runtimeLabel=deepseek?"DeepSeek Harness":"Claude Code";
 const [autoOnline,setAutoOnline]=useState(true);
 const [ownerUserId,setOwnerUserId]=useState("");
 const [platform,setPlatform]=useState<"unix"|"windows"|"linux">("unix");
 const [name,setName]=useState("我的研发电脑");const [command,setCommand]=useState("");const [expires,setExpires]=useState("");const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);const [copied,setCopied]=useState(false);
 const [independent, setIndependent] = useState(false);
 const [extraSeats, setExtraSeats] = useState<Array<{id:string; name:string; ownerUserId:string}>>([]);
 const entries = [{name, ownerUserId}, ...extraSeats];
 const valid = entries.every(entry => entry.name.trim() && entry.ownerUserId)
   && new Set(entries.map(entry => entry.name.trim())).size === entries.length;

 function updateSeats(rows: typeof extraSeats) {
   setExtraSeats(rows);
   setCommand("");
   setCopied(false);
   setError(null);
 }

 async function create() {
   setBusy(true);
   setError(null);
   setCommand("");
   try {
     const invites = [];
     for (const entry of entries) {
       invites.push(await dsp7SeatsApi.quickInvite(companyId, {
         requestId: crypto.randomUUID(), name: entry.name.trim(), ownerUserId: entry.ownerUserId,
         ...(deepseek ? {runtimeKind} : {}), ...(independent ? {independent:true} : {}),
       }));
     }
     const codes = invites.map(invite => invite.invitationId + ":" + invite.token);
     const origin = window.location.origin;
     if (platform === "windows") {
       const steps = codes.map(code =>
         "& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $seatInstaller -Server " +
         powershellQuote(origin) + " -Code " + powershellQuote(code) + (autoOnline ? "" : " -NoService") +
         "; if ($LASTEXITCODE -ne 0) { throw 'Seat setup failed' }"
       );
       setCommand("$seatInstaller = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -UseBasicParsing -Uri " +
         powershellQuote(origin + "/dsp7-install.ps1") + " -OutFile $seatInstaller; " +
         steps.join("; ") + " } finally { Remove-Item -LiteralPath $seatInstaller -ErrorAction SilentlyContinue }");
     } else {
       const steps = codes.map(code =>
         'python3 "$seat_installer" --server ' + shellQuote(origin) + ' --code ' + shellQuote(code) +
         (platform === "linux" ? " --headless" : "") + (autoOnline ? "" : " --no-service")
       );
       setCommand('(seat_installer=$(mktemp) && trap \'rm -f "$seat_installer"\' EXIT && curl -fsS ' +
         shellQuote(origin + '/dsp7-install.py') + ' -o "$seat_installer" && ' + steps.join(" && ") + ')');
     }
     setExpires(invites[0].expiresAt);
     setCopied(false);
   } catch (e) {
     setError(e instanceof Error ? e.message : "无法生成接入命令");
   } finally {
     setBusy(false);
   }
 }
 async function copy(){
  setError(null);
  setCopied(false);
  try {
    await copyTextToClipboard(command);
    setCopied(true);
  } catch {
    setError("复制失败，请选中上方命令，按 ⌘C（macOS）或 Ctrl+C（Windows／Linux）复制。");
  }
 }
 return <section className="space-y-4 rounded-lg border border-border p-4">
  <h2 className="text-lg font-medium">接入研发电脑（管理员）</h2>
  <p className="text-sm text-muted-foreground">支持 macOS／Linux 与原生 Windows 接入。检测本机 Harness 和已有配置；确认接入后选择项目仓库。电脑主动连接网站，无需配置 SSH。</p>
  <label className="block text-sm">席位运行器<select className="mt-1 block w-full rounded-md border border-input bg-background p-2 text-sm" disabled={busy} value={runtimeKind} onChange={e=>{setRuntimeKind(e.target.value==="deepseek"?"deepseek":"claude");setCommand("");setCopied(false);setError(null);}}><option value="claude">Claude Code CLI</option><option value="deepseek">DeepSeek Harness</option></select></label>
  {deepseek&&<p className="text-sm text-muted-foreground">安装器会为此席位准备独立的 DeepSeek SDK。可在本机输入 API Key，或在密钥提示处回车并确认，接入后到「设备与诊断 → 执行模型」单独配置。</p>}
  <label className="block text-sm">本机环境<select className="mt-1 block w-full rounded-md border border-input bg-background p-2 text-sm" disabled={busy} value={platform} onChange={e=>{setPlatform(e.target.value as "unix"|"windows"|"linux");setCommand("");setCopied(false);setError(null);}}><option value="unix">macOS／Linux（终端）</option><option value="linux">Linux 服务器（无桌面）</option><option value="windows">Windows（原生 PowerShell）</option></select></label>
  {platform === "linux" && <p className="text-sm text-muted-foreground">
    新席位的分析和交付链任务使用后台伪终端，可通过平台处理业务决策。请预先配置运行器登录、项目权限及 MCP。
    启用自动上线后，在服务器为席位用户执行 <code>loginctl enable-linger 用户名</code>，使用户服务在退出登录后继续运行。
  </p>}
  {platform==="windows"&&<div className="space-y-2 rounded-md bg-muted p-3 text-sm">
   <p>需要 Windows 10 1809+／Windows 11、Python 3.10+（含 pip）、Git for Windows、{deepseek?"DeepSeek API Key（可接入后在网页填写）":"已配置的 Claude Code"} 和 Harness 工程。不需要安装 WSL。</p>
   <p>复制命令到 PowerShell。安装器会补齐 pywinpty 终端依赖，复用 Windows 本机模型配置，并按下方选项配置当前用户的登录启动任务。</p>
   <p>安装后重新打开 PowerShell，使用 <code>harness</code>。网页启动请求会打开本机可见窗口；退出 Windows 登录、休眠或断网时席位会离线。首次接入后请检查心跳并验证模拟工单。</p>
  </div>}
  <label className="block text-sm">接入方式
    <select className="mt-1 block w-full rounded-md border border-input bg-background p-2 text-sm"
      disabled={busy} value={independent ? "independent" : "reuse"}
      onChange={event => { setIndependent(event.target.value === "independent"); updateSeats([]); }}>
      <option value="reuse">首次接入或复用已有席位</option>
      <option value="independent">新增独立席位（可批量接入）</option>
    </select>
  </label>
  <fieldset disabled={busy} className="space-y-3">
  <div role="group" aria-label="席位负责人" className="space-y-2 text-sm"><span>席位负责人</span><SeatOwnerSelect companyId={companyId} value={ownerUserId} disabled={busy} onChange={id=>{setOwnerUserId(id);setCommand("");setError(null);}}/></div>
  <label className="block text-sm">电脑席位名称<Input value={name} maxLength={100} onChange={e=>{setName(e.target.value);setCommand("");setCopied(false);}}/></label>
  {independent && <>
    {extraSeats.map((row, index) => <div key={row.id} className="space-y-2 border-t pt-3">
      <label className="block text-sm">席位名称
        <Input value={row.name} maxLength={100} onChange={event => updateSeats(extraSeats.map(item =>
          item === row ? {...item, name:event.target.value} : item))}/>
      </label>
      <div role="group" aria-label={`席位 ${index + 2} 负责人`} className="space-y-2 text-sm">
        <span>席位负责人</span>
        <SeatOwnerSelect companyId={companyId} value={row.ownerUserId} disabled={busy}
          onChange={id => updateSeats(extraSeats.map(item => item === row ? {...item, ownerUserId:id} : item))}/>
      </div>
      <Button type="button" variant="outline" onClick={() => updateSeats(extraSeats.filter(item => item !== row))}>移除此席位</Button>
    </div>)}
    <Button type="button" variant="outline" onClick={() => updateSeats([...extraSeats, {id:crypto.randomUUID(), name:"", ownerUserId}])}>添加席位</Button>
    <p className="text-xs text-muted-foreground">每个席位使用独立配置和后台服务。请使用不同名称，在同一台电脑执行一次命令，按顺序确认各席位的 Harness 目录。</p>
    {new Set(entries.map(entry => entry.name.trim())).size !== entries.length && <p role="alert">席位名称重复，请修改。</p>}
  </>}
  </fieldset>
  <div className="space-y-2 rounded-md bg-muted p-3"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={autoOnline} disabled={busy} onChange={e=>{setAutoOnline(e.target.checked);setCommand("");setCopied(false);}}/>登录电脑后自动上线（推荐）</label><p className="text-xs text-muted-foreground">{autoOnline?"接入时安装当前用户的后台服务，设置登录后自动上线并立即启动，安装后核验结果。无需每天执行上线命令。":"此命令不安装后台服务，需手动运行接入桥；不会停用电脑已有的后台服务。"}{platform !== "linux" && ` 需要登录该操作系统用户才能打开可见的 ${runtimeLabel} 终端。`}已阻塞的任务需单独恢复。</p></div>
  <ol className="list-decimal space-y-2 pl-5 text-sm"><li>准备好 {deepseek?"Python 3.10+（含 venv 和 pip）、DeepSeek API Key（可接入后在网页填写）":"Claude Code、Python 3.9+"}、Git 和 Harness 工程。</li><li>生成接入命令，在本机终端执行（Windows 用 PowerShell）；检查检测到的路径并输入 yes。</li><li>选择项目与本机仓库，回到此页确认电脑在线。</li></ol>
  <p className="text-xs text-muted-foreground">管理员统一指定负责人并生成接入命令，交给负责人在自己的电脑执行。负责人登录后可配置自己的席位。已有电脑的负责人可在席位详情中调整，无需重复接入。</p>
  {command&&<div className="space-y-2 rounded-md bg-muted p-3"><p className="text-xs">有效期至 {new Date(expires).toLocaleString()}；命令含一次性接入码，请勿转发。</p><pre className="overflow-x-auto whitespace-pre-wrap break-all text-xs"><code>{command}</code></pre><Button variant="outline" onClick={()=>void copy()}>{copied?"已复制":"复制接入命令"}</Button></div>}
  {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
  <div className="flex justify-end"><Button disabled={busy||!valid} onClick={()=>void create()}>{busy?"正在生成…":command?"重新生成接入命令":"生成接入命令"}</Button></div>
  <p className="text-xs text-muted-foreground">以后关联其他项目，在执行环境内运行 <code>harness repo connect</code>，选择项目和目录即可。{platform === "linux" ? "分析及交付链任务可在后台执行，普通交互式 Jira 任务仍需图形桌面。" : "Windows／macOS 支持打开可见终端，Linux 自动打开终端需要图形桌面。"}</p>
 </section>;
}
