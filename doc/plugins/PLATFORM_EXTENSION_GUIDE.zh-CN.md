# 智研协同平台扩展开发指引

选扩展入口时，先确定谁消费结果。同一份 CI 报告可以给 Agent 查询、在工单上展示，也可以作为签署依据。前两种需求分别对应连接器和界面插件。只有第三种需要在交付模板里绑定必需检查，由宿主在人工验收时核对被测版本。

## 1. 可扩展场景

| 扩展场景 | 典型需求 | 扩展机制 |
| --- | --- | --- |
| 交付流程配置 | 不同项目采用不同阶段、执行人、评审人和返工规则 | 组织交付模板、项目覆盖 |
| 验收材料补充 | 在人工验收时展示 CI 报告、测试报告、评审结论或其他交付证据 | 交付链证据提供器 |
| 验收前检查 | 要求构建扫描通过、测试质量达标后才能提交人工验收 | 交付链必需检查插件 |
| Agent 工作方法 | 增加需求分析规范、测试用例编写方法、代码评审规则 | Skill |
| 正式交付执行能力 | 让席位支持新的研发任务类型、工作流或成果回执 | Harness 能力、DSP7 Bridge |
| 业务页面与看板 | 在工单详情展示外部资料，增加项目看板、统计面板或操作入口 | 插件 UI 插槽、插件页面 |
| Agent 工作看板 | 展示 Agent 任务进度、运行状态、工作量或自定义指标 | 原生仪表盘的 `dashboardWidget` 插槽，或独立插件页面 |
| 事件与自动化处理 | 工单变化后同步外部系统、定时检查状态、发送提醒 | 插件事件、定时作业、Webhook |
| 外部系统工具接入 | 让 Agent 查询 GitLab、知识库、测试平台或其他业务系统 | Apps 连接器、远程 MCP |
| 外部事件与数据同步 | 接收 CI 回执、同步缺陷、导入外部任务、回写处理结果 | 插件 Webhook、插件 API、现有业务 REST API |
| Agent 运行器接入 | 接入新的 Agent CLI、模型运行器或自定义执行进程 | Agent Adapter |
| 执行环境扩展 | 接入新的沙箱、容器、远程机器或研发电脑 | 环境插件、沙箱 Provider、DSP7 Bridge |
| 新交付节点与依赖编排 | 在设计和编码之间增加合规复核节点，指定负责人并约束下游派单 | 交付模板的人工独立办理节点 |

交付链插件支持验收前的证据提供器和必需检查。交付模板支持在设计与编码之间添加人工独立办理节点。外部 Worker 节点和通用阶段间锚点仍在二期设计中。

### 按需求选择扩展入口

| 要解决的问题 | 现有机制 | 从哪里开始 |
| --- | --- | --- |
| 项目采用不同的阶段、评审人、人工或 Agent 分工、返工规则 | 发布组织交付模板，或在项目级覆盖。新实例使用生效版本，在途实例使用启动时的快照 | [模板定义与校验](../../packages/shared/src/delivery-templates.ts) |
| 给 Agent 补充业务方法，或让研发席位执行正式交付任务 | 一般任务用 Skill 分发方法和操作说明。正式交付还需要 Harness 工作流、席位能力登记和宿主可核验的回执 | [Skills 开发](../DEVELOPING.md#app-shipped-skills-catalog) · [DSP7 Bridge](../../integrations/dsp7-bridge/README.md) |
| 给工单加资料页、做看板、处理事件或定时同步 | 系统插件用 manifest 声明能力与入口，Worker 处理业务，UI 插槽呈现结果 | [插件作者手册](./PLUGIN_AUTHORING_GUIDE.md) · [可运行示例](../../packages/plugins/examples/plugin-kitchen-sink-example/README.md) |
| 让 Agent 查询知识库、代码托管服务或测试系统 | 对接已有远程 MCP。需要专属认证、配置或目录展示时，按 Apps 连接器手册接入 | [通用远程 MCP](../connections/GENERIC-REMOTE-MCP.md) · [连接器开发手册](../connections/CONNECTOR-PLAYBOOK.md) |
| 从外部服务接收事件、同步或回写工单 | 使用插件 Webhook、插件专属 JSON API 或现有业务 REST API。接收端校验来源、组织和资源归属，用事件标识去重 | [插件 API 路由](./PLUGIN_AUTHORING_GUIDE.md#scoped-plugin-api-routes) · [平台 REST 契约](../SPEC-implementation.md#10-api-contract-rest) |
| 新增 Agent CLI、运行环境、沙箱或研发电脑席位 | Agent Adapter 对接运行器；环境插件管理运行环境生命周期；受管研发电脑通过 Bridge 接入 | [Adapter 注册入口](../../server/src/adapters/registry.ts) · [沙箱能力契约](./SANDBOX_PROVIDER_CAPABILITIES.md) · [文件同步钩子](./SANDBOX_FILE_SYNC_HOOKS.md) |
| 在人工验收前附上交付材料，或要求每个被测构建均通过外部检查 | 交付链插件声明证据提供器或必需检查，由管理员授权并绑定模板 | [构建报告示例](./examples/delivery-build-report/manifest.mjs) |
| 在设计与编码之间插入独立办理节点，或改变派单、预算、签署权限 | 首批人工节点可在模板配置。其他位置的编排见二期设计。修改派单、预算和签署权限走主工程 | [交付链扩展设计](../plans/2026-12-14-delivery-chain-plugin-extensions.md) · [V1 实现契约](../SPEC-implementation.md) |

原平台方案还记录了 Jira、轻舟、钉钉、知识库和质量看板的接入场景及验收口径。[原平台扩展方案](../plans/2026-12-12-platform-extension-plan.md)

### 组织级扩展中心

在组织侧栏选择「资源 → 扩展中心」，可查看当前组织可见的扩展。列表地址为 `/:companyPrefix/extensions`，详情地址为 `/:companyPrefix/extensions/:kind/:id`。详情链接保留组织和筛选条件，点击「返回扩展中心」可回到原列表。

默认查看「组织默认」范围。要确认某个项目使用了哪些交付扩展，先切换「项目范围」，再按名称、用途或贡献键搜索，也可按「扩展类型」「贡献类型」和「状态」筛选。贡献类型包括独立页面、看板组件、交付证据和必需检查。状态可选「可用」「已绑定」「待处理」。

下图使用本地演示数据。在「示例交付项目」中筛选「系统插件」和「必需检查」，再点击列表中的「构建质量检查」打开详情。

![扩展中心目录，左侧高亮资源下的扩展中心，列表按项目、系统插件和必需检查筛选](../assets/organization-extension-center/extension-directory.png)

| 展示对象 | 详情及操作 |
| --- | --- |
| 系统插件与看板 | 每个插件显示一次，详情列出版本、运行状态和可见贡献。具备权限的独立页面显示「打开页面」。当前工作台未挂载的看板组件会显示原因 |
| 交付链证据与检查 | 贡献详情显示授权状态及来源、当前生效模板的绑定和固定版本，也会提示固定制品或共享连接异常。组织管理员可点击「配置交付模板」进入「AI交付链」，查看具体报告和检查结果请打开对应交付实例 |
| Skills、Apps 与 MCP | 展示组织可用技能、连接及其各自状态，链接到已有技能或连接页面。连接详情沿用原有凭据访问权限 |
| Adapter 与执行环境 | 展示运行器和环境的登记状态及其关联的可见 Agent，提供有权限的管理入口 |
| Harness | 按 Git 仓库、能力领域和 profile 合并展示。组织成员可浏览当前范围可路由的 Harness 及其能力角色。对有权限的席位，详情显示运行器、适用范围、登记角色、版本和席位入口。选择项目后，目录展示该项目范围内和组织通用的能力 |

在同一个插件详情里，`build-check` 已绑定到项目模板 v2，固定插件版本为 1.0.0。`build-report` 已获授权，仍需通过「配置交付模板」将它添加到当前模板。

![构建质量检查详情，显示组织授权来源、必需检查的项目模板绑定和交付证据的配置入口](../assets/organization-extension-center/delivery-plugin-detail.png)

扩展中心是只读目录。普通成员按权限查看资源及当前生效模板已绑定的插件贡献。组织管理员还可查看可供配置的交付贡献。实例管理员可从「管理中心 → 高级管理 → 插件」安装、配置、启停或卸载插件。[管理中心](../../ui/src/pages/ManagementCenter.tsx) · [插件管理页](../../ui/src/pages/PluginManager.tsx)

排查交付插件时，在同一项目范围依次核对插件运行状态、贡献授权和模板绑定。插件升级后若提示「当前制品待授权」或「模板固定版本待更新」，从「配置交付模板」核对授权并发布匹配的模板。部分目录来源读取失败时，页面会标出受影响的来源，可点击「重试」。[管理员安装并绑定模板](#管理员安装并绑定模板) · [组织级扩展中心详细设计](../plans/2026-12-14-organization-extension-center.md)

## 2. 开发一个普通系统插件

以下命令从当前 Paperclip 仓库根目录执行，假设已安装 `paperclipai` CLI。使用本分支的 SDK 可获得与分支宿主匹配的类型和协议。

```bash
# 终端一：启动开发实例
PORT=3120 pnpm dev
```

```bash
# 终端二：确认目标后，在主仓库之外创建插件
export PAPERCLIP_API_URL=http://127.0.0.1:3120
paperclipai plugin target
paperclipai plugin init @acme/quality-panel \
  --output ../paperclip-extensions \
  --sdk-path "$PWD/packages/plugins/sdk"
cd ../paperclip-extensions/quality-panel
pnpm install
pnpm typecheck
pnpm test
pnpm build
paperclipai plugin install "$PWD"
paperclipai plugin list
```

用 `paperclipai plugin inspect <plugin-key>` 检查列表中的实际插件标识、版本、状态和最近错误。普通本地路径插件可在源码目录运行 `pnpm dev` 持续构建，宿主监听构建产物。安装路径须能从运行宿主的机器访问。分支实例选择、重载行为及常见失败见[本地开发指引](./LOCAL_PLUGIN_DEVELOPMENT.md)。

| 修改位置 | 怎么写、怎么验证 |
| --- | --- |
| `package.json`、`src/manifest.ts` | 在 `paperclipPlugin` 中指向编译产物。manifest 使用稳定的 `id`，声明版本、能力、Worker 和可选 UI 入口。核对声明的作业、工具、路由和插槽均有对应实现 |
| `src/worker.ts` | 通过 `definePlugin` 定义生命周期，在 `setup(ctx)` 注册处理逻辑，入口调用 `runWorker`。需要访问工单、HTTP 或密钥时，通过相应 SDK 能力调用宿主 |
| `src/ui/` | manifest 的插槽类型决定展示位置，`exportName` 对应 UI 模块实际导出。例如仪表盘组件使用 `dashboardWidget` 和 `ui.dashboardWidget.register`。以目标成员身份验证加载和业务数据可见性 |
| 插件状态与服务端接口 | 游标等轻量状态可用 `ctx.state`。需关系查询和迁移时声明插件数据库命名空间并使用 `ctx.db`。插件 JSON 路由声明在 `apiRoutes`，由宿主在 `/api/plugins/:pluginId/api/*` 下解析组织、认证与 checkout 策略 |

Worker 和同源 UI 都按受信代码安装。Worker 调宿主的权限由 capability 控制，浏览器里的组件还受当前用户身份和服务端资源权限约束。内网实例的管理路由可能限制普通成员发现 UI 贡献，联调时使用实际业务角色验证。最小例子可以对照一个仪表盘插槽的 manifest 和 Worker。[Hello World 示例](../../packages/plugins/examples/plugin-hello-world-example/README.md) · [SDK 接口](../../packages/plugins/sdk/README.md)

### Agent 工作看板扩展

原生 Paperclip 的 Dashboard 页面提供 `dashboardWidget` 插槽。插件在 manifest 中声明 `ui.dashboardWidget.register` 和对应的 `dashboardWidget` 插槽，在 UI 包中按 `exportName` 导出 React 组件。宿主向组件提供当前组织上下文，插件可以通过 SDK 和宿主授权接口读取 Agent、任务及运行信息，并展示指标、待处理事项或自定义图表。查询与操作须校验当前组织及用户权限。完整声明和组件示例见 [Hello World 示例](../../packages/plugins/examples/plugin-hello-world-example/README.md) 和 [综合示例](../../packages/plugins/examples/plugin-kitchen-sink-example/README.md)。

需要自己的地址、完整筛选或专用操作时，使用 `page` 插槽提供独立插件页面。当前仪表盘挂载点提供组织上下文，插件需要自行选择要展示的 Agent。Agent 详情页以及待我处理工作台当前没有专用的 Agent 看板插槽，在这些页面内嵌组件需要扩展宿主页面和插件契约。[开发独立任务看板](#开发独立任务看板)

### 从分支到第一个 Agent 看板组件

下面的示例展示当前组织的 Agent 名称与状态。插件代码放在独立目录，宿主使用包含目标插件能力的本地分支运行。示例使用默认脚手架已有的测试、构建配置和 `DashboardWidget` 导出。

#### 1. 准备宿主分支和运行环境

确认正在使用包含所需能力的分支，并检查现有改动。新建 worktree 是可选的，路径和分支名请按本机情况替换。

```bash
cd /path/to/paperclip
git status --short
git branch --show-current
node --version
pnpm --version

# 可选：从已获取的目标分支创建独立工作区
git worktree add -b feature/agent-dashboard ../paperclip-agent-dashboard <本地目标分支>
cd ../paperclip-agent-dashboard
pnpm install
```

Node.js 需要 24.11 或更高版本。开发实例使用的数据库、端口和凭据由当前工作区配置决定，确认使用隔离的开发数据。另开终端，从同一个宿主工作区启动服务。

```bash
PORT=3120 pnpm dev
```

保持服务运行。CLI 的 `plugin target` 显示地址、健康状态和宿主版本。确认启动命令所在的 worktree 和当前进程对应目标分支。

#### 2. 创建独立插件

在宿主工作区的另一个终端中执行。命令中的 `$PWD/packages/plugins/sdk` 指向该分支的 SDK，适合使用尚未发布的 SDK 能力。

```bash
cd /path/to/paperclip-agent-dashboard
export PAPERCLIP_API_URL=http://127.0.0.1:3120
paperclipai plugin target
paperclipai plugin init @acme/agent-work-widget \
  --output "$PWD/../paperclip-extensions" \
  --sdk-path "$PWD/packages/plugins/sdk"
cd ../paperclip-extensions/agent-work-widget
pnpm install
```

脚手架生成的关键文件包括 `src/manifest.ts`、`src/worker.ts`、`src/ui/index.tsx`、`tests/plugin.spec.ts` 及构建配置。`package.json` 的 `paperclipPlugin` 指向 `dist` 下的 manifest、Worker 和 UI。保留这些路径以及脚手架已有的 capability 和事件处理，便于继续运行自带测试。

插件如需独立版本管理，可在插件目录初始化 Git 仓库并创建自己的功能分支。提交插件前检查生成目录中的 `.gitignore`，确保依赖、构建产物及本地凭据按项目约定处理。

#### 3. 声明读取权限和插槽

打开 `src/manifest.ts`，在已有 `capabilities` 数组中加入 `"agents.read"`，保留已有的 `"ui.dashboardWidget.register"`。脚手架已声明 `dashboardWidget`，检查其 `exportName` 为 `"DashboardWidget"`，与下一步 UI 导出一致。可以将该插槽的 `displayName` 改为“Agent 工作状态”。

```ts
// src/manifest.ts 的 capabilities 与 ui.slots 节选
capabilities: [
  "events.subscribe",
  "plugin.state.read",
  "plugin.state.write",
  "ui.dashboardWidget.register",
  "agents.read",
],
ui: {
  slots: [{
    type: "dashboardWidget",
    id: "health-widget",
    displayName: "Agent 工作状态",
    exportName: "DashboardWidget",
  }],
},
```

#### 4. 在 Worker 读取组织内的 Agent

在 `src/worker.ts` 现有 `setup(ctx)` 方法中，保留原有 `ctx.events.on`、`health` 和 `ping` 注册，并加入下面的数据处理器。宿主为插件调用提供公司范围，`ctx.agents.list` 按所传组织读取。示例最多显示 100 条，规模更大时应增加分页。

```ts
ctx.data.register("agent-overview", async (params) => {
  const companyId = typeof params.companyId === "string" ? params.companyId : "";
  if (!companyId) throw new Error("缺少组织上下文");

  const agents = await ctx.agents.list({ companyId, limit: 100, offset: 0 });
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    status: agent.status,
  }));
});
```

#### 5. 实现看板组件

将 `src/ui/index.tsx` 替换为以下组件。`usePluginData` 通过宿主桥调用上一步的 Worker 数据处理器。组织上下文和 `loading`、`error`、空列表均有明确展示。

```tsx
import { usePluginData, type PluginWidgetProps } from "@paperclipai/plugin-sdk/ui";

type AgentRow = { id: string; name: string; status: string };

export function DashboardWidget({ context }: PluginWidgetProps) {
  const { data, loading, error, refresh } = usePluginData<AgentRow[]>(
    "agent-overview",
    { companyId: context.companyId },
  );

  if (loading) return <p>正在读取 Agent…</p>;
  if (error) return <p role="alert">读取失败：{error.message}</p>;

  return (
    <section>
      <h3>Agent 工作状态</h3>
      <button type="button" onClick={() => void refresh()}>刷新</button>
      {!data?.length ? <p>当前组织没有可显示的 Agent。</p> : (
        <ul>
          {data.map((agent) => (
            <li key={agent.id}>{agent.name} · {agent.status}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
```

此组件展示宿主返回的 Agent 状态。若要展示工单进度、运行时长或自定义指标，应在 Worker 增加相应宿主 API 调用、权限声明与数据口径，并测试空值、分页和组织隔离。

#### 6. 构建、安装并验证

```bash
# 在插件目录中执行
pnpm typecheck
pnpm test
pnpm build
paperclipai plugin install "$PWD"
paperclipai plugin list
paperclipai plugin inspect acme.agent-work-widget
```

确认安装目标为 `http://127.0.0.1:3120`，插件状态为 `ready`。在挂载原生 Dashboard 的实例登录并选择组织，打开仪表盘找到“Agent 工作状态”组件，核对名称、状态、刷新、空列表和错误提示。切换组织检查数据范围，再用实际业务角色验证插件 UI 发现及数据访问权限。DSP7 分支的 `/dashboard` 指向 Workbench，当前未挂载该插槽。本分支可按下节添加独立页面并验收同一个组件。[开发独立任务看板](#开发独立任务看板)

后续迭代可在插件目录运行 `pnpm dev` 持续构建。普通本地路径插件的 Worker 会随构建产物更新而重启，界面加载和 manifest 更新应按[本地开发指引](./LOCAL_PLUGIN_DEVELOPMENT.md#reload-semantics-honestly)核对。检查 `plugin inspect` 的版本、状态与错误，确认当前运行实例已加载预期制品。

#### 7. 交付与回归

提交前在插件目录重新运行 `pnpm typecheck`、`pnpm test` 和 `pnpm build`。验证至少覆盖组织切换、无 Agent、读取失败及实际使用角色。通过固定版本包或 distribution catalog 分发时，记录宿主分支、插件版本、SDK 版本与构建制品。先在目标环境验证安装和回滚，再按该环境既有发布流程交付。[分发策略](./DISTRIBUTION-PLUGINS.md)

### 开发独立任务看板

完成上面的第 1–5 步后，在同一个插件中增加一个独立页面。页面复用 `DashboardWidget` 和它的 Worker 数据处理器，并用 SDK 的 `IssuesList` 展示当前组织的任务。

1. **注册页面。** 在 `src/manifest.ts` 的 `capabilities` 中追加 `"ui.page.register"`。在 `ui.slots` 数组里追加以下对象，并保留现有 `dashboardWidget` 插槽。`routePath` 选用未被宿主或其他插件占用的路径段。

   ```ts
   {
     type: "page",
     id: "agent-work-board-page",
     displayName: "Agent 任务看板",
     exportName: "AgentWorkBoardPage",
     routePath: "agent-work-board",
   },
   ```

2. **导出页面组件。** 在 `src/ui/index.tsx` 现有 SDK 导入中加入 `IssuesList` 和 `type PluginPageProps`，然后追加以下导出。任务列表使用宿主的当前用户权限。页面和 Agent 组件都使用 `context.companyId`，切换组织时读取对应的数据。

   ```tsx
   export function AgentWorkBoardPage({ context }: PluginPageProps) {
     if (!context.companyId) return <p>请先选择组织。</p>;

     return (
       <main className="grid gap-5">
         <h2 className="text-xl font-semibold">Agent 任务看板</h2>
         <DashboardWidget context={context} />
         <IssuesList companyId={context.companyId} />
       </main>
     );
   }
   ```

3. **构建并打开。** 执行第 6 步的构建和安装命令，确认插件为 `ready`。实例管理员在「扩展中心」把「扩展类型」设为「系统插件」，把「贡献类型」设为「独立页面」，再进入插件详情点击「打开页面」。也可访问 `/:companyPrefix/agent-work-board`，或用 `plugin list` 返回的安装记录 `id` 打开 `/:companyPrefix/plugins/:pluginId`。验证 Agent 状态、任务列表及组织切换。DSP7 当前的插件页面发现和桥接接口受实例管理员权限约束，交付前用实际使用角色核对入口和数据权限。[插件页面实现](../../ui/src/pages/PluginPage.tsx) · [宿主任务列表](./PLUGIN_AUTHORING_GUIDE.md#shared-host-components)

下图是本地演示实例中的独立页面。上方是插件提供的 Agent 状态组件，下方是在任务列表中切换到「看板视图」后的效果。

![独立 Agent 任务看板，上方显示 Agent 工作状态，下方按任务状态排列演示任务卡片](../assets/organization-extension-center/independent-task-board.png)

交付链插件使用相同的分支、脚手架、构建和安装流程，随后按下一节增加 `deliveryExtensions` 声明及 `onEvaluateDeliveryExtension` 处理器。交付链授权固定制品摘要，修改制品后需要重新核对授权和模板固定版本。

## 3. 把构建报告接入交付验收

### 从分支运行交付链报告示例

以下命令从包含交付链扩展代码的宿主分支根目录执行。准备独立开发实例并确认 `paperclipai plugin target` 指向该实例，步骤见上一节。数据库使用仓库现有迁移流程，确认启动日志中的迁移已完成。

```bash
# 开发实例与插件目录位于同一台机器
mkdir -p server/node_modules/@example/delivery-build-report
cp doc/plugins/examples/delivery-build-report/package.json \
  doc/plugins/examples/delivery-build-report/manifest.mjs \
  doc/plugins/examples/delivery-build-report/worker.mjs \
  server/node_modules/@example/delivery-build-report/

export PAPERCLIP_API_URL=http://127.0.0.1:3120
paperclipai plugin target
paperclipai plugin install "$PWD/server/node_modules/@example/delivery-build-report"
paperclipai plugin inspect example.delivery-build-report
```

宿主工作区需要先安装依赖并构建对应 SDK，使示例 Worker 能解析 `@paperclipai/plugin-sdk`。示例目录按制品整体计算摘要，开发依赖和其他文件放在制品目录之外。确认插件为 `ready` 后，在交付模板中授权 `build-check`，添加绑定并填写报告服务地址。调用由宿主服务器发出，地址需从宿主机器可访问。

要对接实际服务，在独立插件源目录修改示例 Worker 的 URL 构造、认证调用和响应映射，并保留工单及版本核对。修改 manifest 的插件 ID、包名、版本和参数 schema，避免与示例插件冲突。将构建结果发布到新的干净制品目录，再按实际制品摘要授权并发布模板。若已安装插件的制品内容发生变化，重新构建和加载后须检查新摘要及授权状态。

联调时先让报告服务返回下面的 HTTP 200 响应，用含功能测试且被测版本为 `r2` 的实例验证通过。再分别验证 202/404、`failed`、版本变化、撤销授权及恢复授权。插件的业务检查通过后，验收人仍需完成平台上的人工签署。若结果异常，先查看实例扩展记录，再检查 `paperclipai plugin inspect` 和宿主日志。

```bash
# 在宿主仓库根目录运行现有自动化验证
pnpm exec vitest run server/src/__tests__/delivery-build-report-worker.test.ts \
  server/src/routes/delivery-workflows.test.ts
```

### 插件作者声明贡献

示例包导出两个贡献。选择 `build-report` 时，报告缺失会显示原因，人工验收可以继续。选择 `build-check` 时，每个适用功能测试构建都要有当前版本的通过结果，随后仍由验收人签署。一个插件可以同时提供两种贡献，由各项目分别选用。[示例包](./examples/delivery-build-report/package.json) · [完整 manifest](./examples/delivery-build-report/manifest.mjs)

| 声明字段 | 本期取值及用途 |
| --- | --- |
| `deliveryExtensions[].key`、`kind` | 插件负责维护稳定贡献键。证据用 `evidence` 并声明 `delivery.evidence.provide`，检查用 `check` 并声明 `delivery.checks.provide` |
| `protocolVersion`、`anchors`、`inputContract` | 分别使用 `1`、`["beforeAcceptance"]`、`"build-artifact/v1"`。示例访问报告服务还声明 `http.outbound` |
| `configSchema` | 声明模板绑定可填写的 JSON 对象。示例要求 `reportService` 为 URI。需要使用组织连接时，在绑定中填写有效的共享连接引用，凭据由连接或密钥机制管理 |

Worker 实现 `onEvaluateDeliveryExtension(input)`。首次处理读 `phase: "start"`，用 `input.artifact.id` 和 `input.artifact.version` 查询**本次工单、本次构建**。例如示例会请求 `GET /lookup?issue=QA-5&version=r2`。下面是一份可用于联调的报告服务响应，地址和标识均为示例值。

```json
{
  "issue": "QA-5",
  "version": "r2",
  "status": "passed",
  "id": "build-report-217",
  "observedAt": "2026-12-14T08:00:00Z",
  "url": "https://ci.example/reports/217"
}
```

示例 Worker 校验工单及版本，再把外部响应转换成宿主协议。检查返回 `passed` 或 `failed`，携带 `summary`、`observedVersion` 和非空 `evidence`。证据提供器返回 `collected` 和证据列表，或 `unavailable` 和原因。证据条目包含来源、对象标识、版本、采集时间和可选的 HTTP(S) 报告链接。[完整 Worker](./examples/delivery-build-report/worker.mjs) · [请求及结果契约](../../packages/shared/src/delivery-extensions.ts)

当示例报告服务返回 HTTP 202 或 404，检查返回 `pending`、`externalOperationId` 和 `pollAfterSeconds`，证据提供器则报告暂未归档。宿主用 `phase: "poll"` 和同一外部操作标识继续查询。技术重试会复用同一个 `operationId`；如果插件向外部系统提交任务，须用该标识去重或回查，避免重复提交。

### 管理员安装并绑定模板

1. **安装制品。** 交付链授权绑定包内容摘要。准备干净的构建目录，确保入口和运行依赖可用。仓库示例包含 `package.json`、`manifest.mjs` 和 `worker.mjs`，本地 SDK 解析和安装步骤见[示例安装说明](./PLUGIN_AUTHORING_GUIDE.md#delivery-evidence-and-checks-before-acceptance-dsp7)。安装后检查插件状态为 `ready`。
2. **选择范围并授权。** 在「AI交付链」选择组织默认或具体项目，展开「验收前插件扩展」，对所需贡献点击「授权此范围」。项目授权优先于组织授权。
3. **绑定并发布。** 点击「添加到模板」，在插件参数中填写 `{"reportService":"https://ci.example/lookup"}`，替换为本组织真实服务地址。绑定必需检查时启用功能测试阶段，以提供被测版本。点击「发布新版本」，由服务端校验参数、授权和连接，并固定插件版本及制品摘要。
4. **启动并核验。** 用发布后的模板启动新实例，完成原生交付阶段，在实例的「验收前插件扩展」查看运行状态、被测版本和报告。若必需检查未通过，修正原因后填写重检理由并重新检查。返工产生新版本或授权撤销后，旧结果无法用于签署。插件升级需要为新制品授权并发布匹配的模板，已有实例保留原快照。

### 通过 API 联调

下表中的路径均以 `/api/companies/:companyId` 为前缀。读取贡献目录和修改授权需要组织管理权限；查看实例结果沿用该实例的可见性。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /delivery-templates/extensions?projectId=…` | 查询贡献键、类型、版本、摘要、参数 schema 和授权修订号。组织范围可省略查询参数 |
| `POST /delivery-templates/extension-grants` | 提交 `pluginId`、`contributionKey`、`digest`、`expectedRevision`、`enabled` 和可选的 `projectId`。遇到修订冲突，重新读取目录 |
| `POST /delivery-templates` | 通过现有发布接口提交 `definition.extensions`。每个绑定有独立的 `bindingId`，引用插件及贡献，设置 `anchor: "beforeAcceptance"`、`scope: "workflow"`、`kind` 和 `config` |
| `GET /delivery-workflows/:workflowId/extensions` | 查看运行、结果、失效记录及 `canRetry` |
| `POST /delivery-workflows/:workflowId/extensions/:runId/retry` | 管理员提交 `reason`、`expectedInputDigest` 和 UUID 格式的 `requestId`。同一重检请求重发时复用该标识 |

正式签署沿用实例原有 `accept` 接口，宿主在签署事务内复核必需检查。接口字段及错误处理见[模板路由](../../server/src/routes/delivery-templates.ts)和[验收路由](../../server/src/routes/delivery-workflows.ts)。

## 4. 验证、升级与排查

在仓库根目录运行下列测试，可分别验证示例 Worker 与 SDK 的真实子进程通信、模板绑定与数据库签署条件、页面选择贡献并发布。示例测试使用模拟报告服务；接入真实 CI 时，用实际工单验证报告地址、读取权限和版本映射。

```bash
pnpm exec vitest run server/src/__tests__/delivery-build-report-worker.test.ts \
  server/src/routes/delivery-workflows.test.ts ui/src/pages/DeliveryTemplates.test.tsx
```

| 现象 | 检查顺序 |
| --- | --- |
| 插件已安装，模板目录没有贡献 | 用 `plugin target` 确认实例，`plugin inspect` 查看启动错误。核对组织插件开关，以及 manifest 的能力、贡献、协议和 Worker 注册 |
| 发布时提示未授权或版本不符 | 在同一组织及项目重新读取目录，核对贡献键、包摘要、授权修订、连接有效性。授权新制品后再发布模板 |
| 检查一直等待或进入调用异常 | 按运行里的工单和版本查询外部服务，核对等待回执、观测版本、证据字段与时间格式。宿主技术重试耗尽后，管理员核对原因并重检 |
| 看到旧报告，验收仍被拒绝 | 查看当前输入对应的运行及失效历史。核对是否返工、撤权或升级，使用当前版本的结果刷新验收页面 |

生产可通过固定版本的 npm 包或镜像内的 distribution catalog 分发。宿主回滚前先盘点含必需检查的在途实例，完成这些实例或保留兼容的调度和签署服务。详细安装策略、回滚查询及二期范围见[分发与升级](./DISTRIBUTION-PLUGINS.md)、[回滚说明](./PLUGIN_AUTHORING_GUIDE.md#delivery-evidence-and-checks-before-acceptance-dsp7)和[交付链详细设计](../plans/2026-12-14-delivery-chain-plugin-extensions.md)。
