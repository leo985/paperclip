# Paperclip、Harness V2 与 Claude Code 的 Langfuse 集成详细开发设计

2026-12-15 · 详细设计 v1.1 · 待开发评审 · 适用于内网自托管和受管研发席位

**阅读入口**　[自动接入范围](#scope) · [数据模型](#storage) · [服务端算法](#worker) · [HTTP 接口](#api) · [OTLP 映射](#otel) · [测试与发布](#tests)

## 1. 建议与预期效果

**采用内网自托管 Langfuse，由 Paperclip 服务端统一异步导出。** 第一阶段只消费已经入库的受管会话元数据，先让排障人员从工单定位到一次运行的阶段、等待、工具活动和结果。第二阶段在现有 Seat Bridge 解析器补齐按消息归并的模型用量、工具边界和实际加载版本。智枢继续转发模型请求，待请求关联验证通过，再引入网关侧延迟和错误数据。

以一张经历两次执行的研发工单为例。第一次运行停在评审阶段并收到返工意见，第二次运行通过。使用者在 Paperclip 工单中展开两次运行，分别打开对应 Trace，查看每次使用的模型、工具失败、等待区间和 Harness 组合版本。工单最终验收由 Paperclip 展示。只有能够关联到具体评审对象和版本的结果才写作该次运行的评分。

| 决策 | 理由与取舍 |
| --- | --- |
| 一个受管 run 对应一条 Trace，同一工单的多次运行归入一个 Langfuse Session | 按重试、取消、恢复边界分析成本。原生 Claude 会话作为来源保留，工单聚合不依赖终端会话持续存在 |
| 试点先做运行结束后的分析 | 能等待补传、合并增量记录和核对终态。执行中的实时状态仍从 Paperclip 查看 |
| 复用现有 Bridge，官方 Stop Hook 只用于隔离对照 | 受管席位已经读取主会话和子 Agent，统一采集可减少重复记录、凭据分发和多套游标维护 |
| 首期仅采集结构化元数据 | 可排查等待和工具活动，二期增加失败和版本证据。语义评测需要另外准备经过筛选的样本 |
| 按公司和环境隔离 Langfuse 项目 | 项目密钥和读权限可单独撤销。若同一公司内不同席位的可见范围不同，还需按受众拆分项目或限制为授权管理员访问 |

本文是实施建议。生产开关、席位实际加载版本、Langfuse 部署容量及端到端兼容性均待实测。文中的新事件、表名、参数和阈值均为拟议设计。

<a id="scope"></a>

### 1.1 哪些席位可以自动接入

平台运维先为公司配置目标项目和启用时间，再开放席位范围。下表描述开发完成后的行为。现有管理页面可以查到受管会话，是首期接入的首个判断依据。

| 执行入口 | 首期自动导出条件 | 预计可见内容 | 补齐条件 |
| --- | --- | --- | --- |
| 定制版交互式 Claude、平台派发的受管研发、受管分析或交付阶段 | 注册成功，运行、任务、公司、席位与设备通过原校验，满足导出策略 | 运行、已有阶段和等待、工具记录配对、可用的汇总用量 | 二期升级 Bridge 与运行包后增加消息级用量、工具边界、版本 |
| 已注册的其他运行时，例如 DeepSeek | 产生相同受管协议且策略明确包含该运行时 | 只展示已提供的通用字段 | 各运行时用独立解析器适配统一明细契约，逐个验收 |
| 普通 claude_local、Codex、SSH 或自定义适配器仅有 heartbeat run | 首期跳过，记录聚合原因 no_managed_session | Paperclip 原运行详情 | 后续按适配器增加受信绑定和事件源，再开放对应范围 |
| 独立使用 Harness V2、个人 Claude CLI | 无受管绑定，排除在自动导出范围外 | 单独配置的官方 Hook 可写入隔离项目 | 若要挂到工单，必须先通过受管执行入口建立绑定 |
| 人工阶段、模拟回放、启用前历史运行 | 默认排除 | 业务页面保留自身记录 | 如需回放，使用独立测试项目及显式样本清单 |

安装同一个组织包的基础平台和 DSP 可分别选择公司、项目、席位及方法范围。默认采用席位显式名单。开启公司范围的自动纳入模式后，该公司新登记且符合运行时策略的受管席位在下一次符合条件的运行中生效。禁止把空名单解释为全量。配置了方法过滤而当前来源无法证明方法时，按范围未知跳过。

### 1.2 版本交付边界

| 版本 | 交付物 | 启用依赖 | 开发完成的判断 |
| --- | --- | --- | --- |
| P1 | 服务端投影、队列、OTLP 导出、回读、运行面板、删除与急停 | 现有受管协议 v1、内网项目、授权映射 | 旧席位无需加装 Hook 即可看结案后的 Trace，故障时原任务可继续执行 |
| P2 | Bridge 明细协议、运行回执、主子流归并、工具边界 | P1 通过，客户端与服务端双向协商 | 对照真实日志和原用量账本核对逐条数据，验证缺失和断网恢复 |
| P3 | 网关请求映射、评审评分、版本对比 | 智枢可验证的请求关联、业务结果版本 | 并发席位无误归属，业务评审记录能反查评分，修订可追溯 |

## 2. 现有实现与缺口

核对基线为 Paperclip `dsp7/main` 工作树（HEAD `296249afc`）、独立 Paperclip `harnessV2` 工作树（`7345ca541`）及共享 Harness V2 框架（`339ff2df`）。基线用于定位源码，生产实施前需核对实际分支、客户端包和运行配置。

| 来源 | 已有能力 | 实施时如何使用 |
| --- | --- | --- |
| [Paperclip 运行表](../../packages/db/src/schema/heartbeat_runs.ts) | 运行状态、起止时间、usageJson | 提供根节点与对账依据。仅选择与受管会话绑定的运行 |
| [Bridge 采集器](../../integrations/dsp7-bridge/managed_sessions.py) | 按 run 定位唯一主 JSONL，读取子 Agent、Hook、effort 与门禁事件。SQLite outbox 支持分流补传 | 复用来源定位和游标。来源不唯一时记录缺口，不扫描其他个人会话 |
| [用量归并](../../integrations/dsp7-bridge/interactive.py) 和 [用量检查点](../../integrations/dsp7-bridge/outbound.py) | usage_ledger 按文件与 message.id 合并流式记录，按模型汇总输入、输出、缓存读写 | 提取同一套归并逻辑生成明细。禁止整体转发返回值，其中 summary 含会话文本 |
| [受管协议](../../packages/shared/src/managed-sessions.ts) 和 [接收路由](../../server/src/routes/managed-sessions.ts) | 接收 lifecycle、phase、execution、coverage、observation 和内容清单，校验身份与流序号，提供 ACK 和 finalize | 首期只读允许字段。工具清单可关联请求与结果，清单时间仅能说明记录出现时间 |
| [受管计时](../../server/src/services/managed-sessions.ts) | 已区分 executing、waiting、unknown，显式观察的有效窗口为 90 秒 | 直接复用区间算法。等待时长与人工实际投入分别统计 |
| Paperclip 独立 harnessV2 分支的 packages/shared/src/harness-observation.ts | harness.v2.observation-summary/1 记录事件计数、丢弃量和待完成调用等 | 仅在协商成功时附加覆盖信息。当前主工作树的 observation 有独立结构，不能相互替换。该摘要无法证明工具明细、进程退出或平台验收 |
| 共享框架 harness/v2/docs/product-onboarding.md | bundleDigest 标识发布的组织包，activeBundleDigest 标识产品实际加载组合 | 在启动时冻结两个摘要、产品和方法版本。分开记录方法可用、已加载和实际调用 |
| [Paperclip OpenTelemetry](../observability.md) | 配置端点及可选依赖后可导出服务端 traces | 保留基础设施追踪的既有开关与属性白名单。新增业务导出使用独立配置，避免全量 HTTP、数据库等 span 混入 AI 分析 |

**三个容易误判的状态**。阶段退出只能说明已观察到离开，门禁通过须有对应结果。受管会话 finalized 表示补传结束，运行成功须查 run 终态。运行成功之后仍可能发生评审退回，交付质量须查对应业务记录。

## 3. 目标架构与处理时序

```mermaid
flowchart LR
  A[Claude Code 主会话与子 Agent] --> B[Seat Bridge 采集器]
  H[Harness V2 阶段与门禁] --> B
  B --> C[席位 SQLite outbox]
  C -->|原受管协议| D[Paperclip 接收与 ACK]
  D --> E[(已提交的运行和会话数据)]
  E -->|按公司增量读取| F[异步导出 Worker]
  F <--> Q[(导出任务与回读状态)]
  F -->|OTLP HTTP protobuf| L[内网 Langfuse]
  F -->|评分 API| L
  P[Paperclip 运行详情] -->|鉴权后打开| L
  A --> G[智枢网关]
  G -.可信请求关联后.-> F
```

1. **派发与绑定**。沿用实际 run、任务、公司、席位和设备绑定。Bridge 的 outbound 启动路径会设置 PAPERCLIP_RUN_ID 等变量，服务端再用登记记录校验归属。个人终端、未登记会话、模拟运行默认排除。
2. **本地采集**。正常执行期间沿用增量扫描，Stop 可以触发加速扫描。退出、取消、崩溃恢复还需靠扫描及现有补传流程。保留知言、Tracker、Harness 门禁和计时的原有写入职责。
3. **独立导出**。Worker 从已提交的数据发现可导出运行，按公司限流。受管接收事务、续租、审批、预算和 ACK 均不等待 Langfuse。Worker 的读取账号仅可查询所需列或受限视图。
4. **回读与展示**。OTLP 接收成功后记录 accepted。按项目及 Trace ID 回读，核对根节点、预期节点集合和用量后标记 verified。运行页就地显示待同步、已验证、部分缺失或导出失败，点击后才打开外部详情。缺失原因使用固定枚举。
5. **后续评测**。评审、返工或验收有新结果时，由相同 Worker 按业务记录版本单独更新评分。后续评分不重新提交整条 Trace。

### 3.1 正常路径与异常分支

```mermaid
sequenceDiagram
  participant B as Seat Bridge
  participant P as Paperclip
  participant D as PostgreSQL
  participant W as 导出 Worker
  participant L as Langfuse
  B->>P: 注册原生会话并取得 sessionId
  P->>D: 校验 run 与任务，写入会话和绑定
  B->>P: 原有 events 批次
  P->>D: 事务提交数据及各流 ACK
  P-->>B: 返回已确认序号
  opt P2 协商成功
    B->>P: ai-events 明细批次
    P-->>B: 独立 ACK
  end
  B->>P: 原有 finalize
  W->>D: 查终态及绑定，领取任务，冻结快照
  alt 来源缺失或授权冲突
    W->>D: 标记缺口或隔离，记录原因
  else 可发送
    W->>L: 分批发送 OTLP
    L-->>W: 接收响应
    W->>L: 按 Trace ID 分页读取节点
    W->>D: 保存核对状态和计数
  end
```

运行终态、会话收尾和明细到达可能乱序。任意一个先到都由扫描器重查其余条件。读取运行详情只查询本地同步状态，避免页面打开速度依赖 Langfuse 响应。

### 3.2 代码落点和依赖方向

以下为实施时建议的文件划分，实际已存在的源文件附链接。处理流程由路由校验、领域投影、持久化任务、外部客户端依次衔接。

| 代码位置 | 开发职责与测试边界 |
| --- | --- |
| [受管会话路由](../../server/src/routes/managed-sessions.ts) | 提取共享的 own、sourceSession、readable 和审计函数，新增状态、重试、明细端点，复用现有公司和设备校验 |
| packages/shared/src/managed-ai-traces.ts | 定义严格 Zod schema、能力协商、响应类型、错误码及状态枚举，并从包入口导出 |
| packages/db/src/schema/managed_ai_traces.ts | 实现第 5.3 节的数据模型、索引与关联约束，导出 schema，生成增量迁移 |
| server/src/services/managed-ai-traces/ | scope 判定资格，projector 做无网络纯函数转换，queue 负责租约和状态，langfuse-client 负责协议、分页和错误分类 |
| server/src/workers/managed-ai-traces.ts | 独立进程入口，启动校验、扫描、限流、优雅退出和健康指标。停机时停止领取新任务，已发出请求进入回读 |
| [Bridge 受管采集](../../integrations/dsp7-bridge/managed_sessions.py)、[交互启动](../../integrations/dsp7-bridge/interactive.py) | P2 共享已解析事件，复用用量规则，在独立队列中落明细，绝不重复启动 Claude 或全局注册 Hook |
| [前端 API](../../ui/src/api/managed-sessions.ts)、[受管面板](../../ui/src/components/ManagedSessionPanel.tsx) | 在 SessionView 读取状态，沿用工单详情、执行记录与席位详情现有选择逻辑 |

## 4. 身份、层级与事件契约

### 4.1 关联规则

服务端从已核验的 companyId、环境和运行记录选择目标项目。项目标识和写入凭据由服务端配置决定。客户端提供的项目名、标签和环境变量只用于交叉校验。跨公司、错席位、失效绑定或来源冲突进入隔离队列。

| Langfuse 对象 | 建议标识与来源 |
| --- | --- |
| Project | 每个公司、环境和可见人群对应一个项目，配置中维护密钥引用与固定入口 |
| Session | 公司范围内对 taskId 做 HMAC 后的稳定标识。同一任务的多个 run 可比较，父子任务保留各自归属 |
| Trace | 对版本、环境、公司和 runId 的规范化元组做 HMAC-SHA256，取前 16 字节编码为 32 位十六进制 |
| 根 Span 及子节点 | 对 Trace ID、节点种类、稳定源键做 HMAC，取前 8 字节编码为 16 位十六进制。按 OTel 规则排除全零值，固定算法版本和密钥版本 |
| Agent、设备、原生会话 | 仅使用项目内化名。原始 ID 与回查关系留在 Paperclip，独立保存历史映射以支持轮换和删除 |

根节点使用 run 的可证起止时间。只有明确的父调用关系才设置 parentSpanId。并行工具作为兄弟节点，子 Agent 有明确触发工具 ID 时挂到该工具，否则挂到 run 并标记父关系未知。不同运行即使续用同一原生会话，也按实际绑定和采集边界切分。缺少证据时不按时间邻近、操作人或 Key 推断归属。

### 4.2 从源事件到 Langfuse

| 事件 | 映射 | 稳定源键与规则 |
| --- | --- | --- |
| run 结束 | 根 Span，记录 outcome、coverage 和组合摘要 | runId。成功、失败、取消、超时分别保留，缺起点的取消用事件表示 |
| phase、门禁 | 成对阶段 Span 或单点事件 | 流 ID 与开始序号。重开创建新的阶段实例，observed 不升级为 passed |
| execution | 等待区间及执行、等待、未知时长 | 复用 timingFor 和 executionIntervals。并行子任务时长不累加为整单用时 |
| tool_call、tool_result | 首期记录工具活动与配对状态，二期有成对边界再生成工具 Span | 受管会话、流 ID、toolCallId。仅有调用时标记结果未知，结果出现不代表执行成功 |
| 模型消息 | 二期生成 Generation，字段含模型、分项用量和数据来源 | 会话、稳定来源流、message.id。无法证明开始时间时保留单点记录并排除延迟分析 |
| coverage、异常退出 | 缺口事件及完整性标记 | 使用类型码和数量，保留丢弃、截断、未配对及迟到量，缺失数值留空 |
| 评审和交付 | Score 或工单级指标 | 业务记录 ID、版本、指标名。只有精确关联本次交付版本时才写入 Trace |

以下为拟议的内部模型事件示例，用于开发和联调。示例使用虚构标识，外发前还需转换成 OTLP 属性。

```json
{
  "schema": "paperclip.ai-generation/1",
  "streamRef": "main",
  "messageRef": "m_7fa1",
  "model": "example-model",
  "observedAt": "2026-12-15T03:12:37Z",
  "usage": {
    "input": 320,
    "output": 96,
    "cacheRead": 1600,
    "cacheCreation": 128
  },
  "source": "claude_transcript",
  "timingCoverage": "end_only"
}
```

二期使用独立版本化能力协商。沿用原受管身份、机器校验和去重方式，新增有界的明细批次与独立游标，避免可选采集阻塞原会话 finalize。旧服务端不声明能力时客户端跳过扩展。新服务端接收旧客户端时只导出可证字段。严格校验非负整数、时间格式、模型和工具枚举、批次大小，拒绝额外字段。禁止直接扩展旧的严格摘要对象。

### 4.3 用量与成本

- Claude 同一来源流中的同一 message.id 可能分多行出现。复用 usage_ledger 的四项计数逐项取最大值规则，按 tool_use.id 合并工具集合。跳过主流中重复的 sidechain 记录。单独核对主会话和子 Agent，遇到消息 ID 冲突保留缺口。
- 首期 run 汇总只用于对账和元数据展示。二期由去重后的 Generation 唯一贡献 Langfuse 用量。缓存读取、缓存创建与普通输入分别存储，转换到 Langfuse 前用真实模型样本核对计价定义。模型未定价时费用留空。
- 智枢是请求级运营与费用核对来源，Paperclip 使用既有预算账本。取得可靠请求标识后，用智枢补充首 Token 延迟、上游状态和重试次数。相同请求只选一个计费来源，重试中实际发生的多笔计费分别保留。无法关联时只做独立汇总，注明覆盖率。
- 从模型请求发起到首 Token、模型完整响应、工具运行、人工等待和整单历时使用不同指标。JSONL 记录间隔无法证明首 Token 延迟。

<a id="otel"></a>

### 4.4 OTLP 与 Langfuse 协议

固定一个通过联调的 Langfuse 版本，以下属性以 v4.96.0 源码为依据。发送器采用独立资源名 paperclip-managed-ai，直接构造 ExportTraceServiceRequest，明确设置 traceId、spanId、parentSpanId 和起止时间。十六进制 ID 在 protobuf 中解码为 16 或 8 字节，时间用 UTC Unix 纳秒整数，TypeScript 以 bigint 转换毫秒，避免浮点精度损失。

| OTLP 字段或属性 | 写入规则 | 回读断言 |
| --- | --- | --- |
| name、langfuse.trace.name、session.id | 根节点固定为 paperclip.run，Session 使用任务化名，同一 Trace 各批次一致 | 根节点唯一，同一工单跨运行 Session 一致 |
| langfuse.environment、langfuse.release | 服务端环境枚举与运行时已证实的版本，缺失时省略版本 | 与目标环境和冻结回执一致 |
| langfuse.trace.metadata | 以 JSON 字符串编码白名单对象，含 outcome、coverage、产品和已确认的摘要 | 无自由文本、业务原始 ID 或路径 |
| langfuse.observation.type | 根及阶段用 span，工具用 tool，模型用 generation，单点活动用 event | 在目标版本核对映射后的类型及 parentObservationId |
| langfuse.observation.model.name、langfuse.observation.usage_details | 仅模型明细写入。用量对象序列化为 JSON 字符串，字段采用 input、output、cache_read_input_tokens、cache_creation_input_tokens | 一条消息只出现一次，四项分别对账。缓存价格映射未通过时关闭费用展示 |
| langfuse.observation.metadata、langfuse.observation.level | 只放已批准枚举和计数。已证实的执行错误标 ERROR，取消与缺口放独立状态 | 错误可按类别定位，缺口不虚构业务失败 |

单点活动使用独立的零时长节点，标记 timingCoverage=point，耗时分析排除这些节点。对只有结束记录的模型消息，保留 Generation 与分项用量，记录 timingCoverage=end_only，按同样方式排除延迟。上报前检查时间倒置、父节点缺失和 ID 冲突。冲突节点隔离，根节点可单独声明部分覆盖。

| 操作 | 接口及处理 |
| --- | --- |
| 发送 | POST /api/public/otel/v1/traces，Content-Type 为 application/x-protobuf。按项目设置 Basic 凭据，限制目标主机并禁用跨域重定向 |
| 核对 | GET /api/public/v2/observations，按 traceId 过滤，指定 fields=core,basic,usage,model,metadata，limit=100。逐页携带 meta.cursor，空页有游标仍继续。游标重复或超时转待核对 |
| 评分 | POST /api/public/scores，发送确定性 id、traceId、name、dataType、value 和已批准来源版本。用 GET /api/public/v3/scores 按 traceId 回读，按评分 ID 核验 |
| 删除 | 按已保存的评分和 Trace 标识调用目标版本删除接口，评分路径为 DELETE /api/public/scores/{scoreId}，Trace 路径为 DELETE /api/public/traces/{traceId}。部署前以隔离项目验证删除、异步可见性和版本权限 |

回读使用同一项目和查询时间窗口，包括回填的实际历史时间。核对集合为每个节点的 ID、父 ID、类型、分项用量，另查根的 Session 和节点元数据。将需核对的短摘要同步写入根 observation metadata，元数据值超过 200 字符时按指定键使用 expandMetadata。需要的附加字段由选定版本的字段组提供。若 API 排序或分页发生变化，按 ID 建集合对比，不能仅按总数判断。首次上线前用固定样本确认字段组、类型大小写、事件可见性、缓存计价及删除接口。

参考 [OTel 属性定义](https://github.com/langfuse/langfuse/blob/v4.96.0/packages/shared/src/server/otel/attributes.ts)、[Observations API](https://github.com/langfuse/langfuse/blob/v4.96.0/fern/apis/server/definition/observations.yml) 和 [Scores API](https://github.com/langfuse/langfuse/blob/v4.96.0/fern/apis/server/definition/scores.yml)。

## 5. 实施拆分与可靠性

### 5.1 最小可运行版本

| 交付单元 | 实施内容 | 完成条件 |
| --- | --- | --- |
| 内网平台 | 在隔离环境部署 Langfuse，固定已验证的 Web、Worker、PostgreSQL、ClickHouse、Redis、对象存储版本，配置 TLS、项目及密钥 | 合成 Trace 经写入和回读后可在页面查看，测试项目与生产隔离 |
| Paperclip 服务端 | 新增受限数据投影、任务发现器、导出 Worker，首期只处理启用时间后的受管 run | 现有 Bridge 可直接产出根节点、阶段、等待和工具活动。终态、缺口与平台核对一致 |
| Paperclip UI 和 API | 在现有运行详情旁增加同步状态及入口，服务端复用受管会话读取权限，返回固定域名下的详情地址 | 无权用户拿不到链接，Langfuse 独立鉴权。页面刷新后保留本次运行位置 |
| Bridge 与 Harness V2 | 二期提取用量归并逻辑、冻结启动回执、增加成对工具边界和子 Agent 关系，复用组织渠道按席位灰度 | Mac 与 Windows 的真实受管运行均通过，旧版本仍正常上报 |
| 智枢和评测 | 三期验证可信请求标识，接入有证据的评审结果和基准数据集 | 两个并发 run 无串单，费用无重复，评测可追溯到样本与组合版本 |

首次落地建议将 Worker 放在 Paperclip 服务端代码库中独立运行，复用数据库类型和身份策略。按仓库约定使用 Drizzle schema 和生成迁移，按变更同步 shared、server、UI。导出器单独构建 OTLP 批次，保留历史时间戳和确定性 ID。只修改全局 OTEL_EXPORTER_OTLP_ENDPOINT 无法完成上述数据转换。

### 5.2 导出任务和重放

建议新增公司范围的导出任务表。记录 companyId、runId、目标项目引用、映射版本、源快照摘要、traceId、状态、尝试次数、下次执行时间、租约到期时间、已核对的节点数和错误码。唯一键覆盖公司、运行、目标项目、映射版本与快照摘要。快照只保留白名单投影或可重建的源引用，避免保存全文副本。

- **发现**。按结束时间和 ID 做增量扫描，定期重扫未完成项与最近变更，覆盖同秒并发和迟到补传。run 终态且受管流 finalized 后生成快照。建议等待上限 15 分钟，超时先输出带缺口的结果，后续只补可确认的差异。
- **并发**。多 Worker 以短事务领取任务并设租约，网络请求放在事务外。租约过期可重新领取，提交结果须校验租约所有者和版本。删除标记与停用状态在发送前再次检查。
- **传输**。使用项目级 Basic 认证向内网实例的 `/api/public/otel/v1/traces` 发送 OTLP/HTTP protobuf。凭据只从受控密钥存储解析。检查 HTTP 结果及 OTLP partial_success。接收成功后等待异步入库，再通过所选版本的查询 API 回读。
- **重试**。超时先查已存在节点，按缺失 ID 重放。429 遵循 Retry-After，网络异常和 5xx 使用带抖动的指数退避。401/403 暂停该项目并告警，结构错误隔离。建议连续 8 次失败转人工处理。批次过大时拆分，单条超限隔离。
- **幂等边界**。本地任务去重无法单独保证远端只计一次。试点必须验证同一 Trace/Span ID 重发、响应丢失、迟到更新及用量聚合行为。若所选版本无法可靠覆盖，冻结已验证节点，迟到项写独立补充事件，无法判断是否已送达的计费节点转人工核对。
- **积压与恢复**。按公司限制并发、队列容量与保留时间，积压期间暂停新增导出并记录待补范围。恢复后从已确认游标补扫，源数据已过期则明确标记缺失。

<a id="storage"></a>

### 5.3 持久化模型与迁移

源表定义见 [受管会话 schema](../../packages/db/src/schema/managed_sessions.ts)。dsp7_managed_sessions 的原生唯一键覆盖公司、席位、机器和原生会话，数据库没有给 run_id 单列加唯一约束。导出前按公司和 run 聚合，逐条核验 dsp7_managed_bindings。多个来源的任务、席位或执行时负责人冲突时隔离整个 run。来源一致时，一个根下面按受管会话分组，节点键包含会话标识。任一来源被删除，整条 Trace 进入删除流程。

拟新增下列表，统一使用 UUID 主键、company_id、created_at 和 updated_at。时间用 timestamptz，序号用 bigint，摘要用小写十六进制。除标有 ? 的列外均非空，状态采用带 CHECK 约束的 text。业务表的公司外键指向 companies，清理队列需在组织物理删除前完成远端核对。清理记录仅保留必要的伪名和目标引用。

| 表名及阶段 | 主要列 | 唯一约束与索引 |
| --- | --- | --- |
| managed_ai_targets · P1 | environment text、project_ref text、endpoint_ref text、secret_ref text、key_version int、enabled bool、enabled_from timestamptz、scope jsonb、revision int | UNIQUE(company_id, environment, project_ref)。一条 run 只能命中一个有效目标，重叠策略拒绝生效 |
| managed_ai_traces · P1 | run_id uuid、task_id uuid、target_id uuid、trace_id char(32)、revision int、session_ref text、id_key_version int、coverage text、source_state text、expires_at timestamptz、deleted_at?、verified_at? | UNIQUE(company_id, run_id, target_id)，UNIQUE(target_id, trace_id)，索引(company_id, task_id)及(expires_at) |
| managed_ai_jobs · P1 | trace_ref uuid、kind text、mapping_version int、snapshot_hash char(64)、state text、attempt int、next_at timestamptz、lease_token? uuid、lease_until? timestamptz、error_code? text、expected_count int、verified_count int | UNIQUE(company_id, trace_ref, kind, mapping_version, snapshot_hash)。按(state, next_at, id)和(lease_until)建待处理索引 |
| managed_ai_nodes · P1 | trace_ref uuid、node_id text、parent_id? text、kind text、payload_hash char(64)、projection? jsonb、delivery_state text、last_job_id uuid | UNIQUE(company_id, trace_ref, node_id)。保存已发送节点身份，核验后清空临时投影。评分 ID 与 Span ID 使用独立前缀 |
| managed_ai_cursors · P1 | target_id uuid、source text、watermark_at timestamptz、watermark_id uuid、revision int | UNIQUE(company_id, target_id, source)。按来源分开维护扫描位置 |
| managed_ai_details · P2 | session_id uuid、stream_id text、seq bigint、event_id uuid、occurred_at timestamptz、event_kind text、digest char(64)、payload jsonb | UNIQUE(company_id, session_id, stream_id, seq) 和 UNIQUE(company_id, session_id, event_id) |
| managed_ai_streams · P2 | session_id uuid、stream_id text、ack_seq bigint、end_seq? bigint、sealed_at? timestamptz | UNIQUE(company_id, session_id, stream_id)。仅用于明细，原 managedStreams 不计入这组序号 |

约束与清理规则如下。

- 新表之间使用带 company_id 的复合外键，被引用表增加对应唯一键。对已有表按 company_id 和实体 ID 联合校验，拒绝只按 UUID 查询。保留 run_id、task_id 作为受限来源引用，源记录级联消失时由清理扫描器按关联缺失触发删除。目标项目引用在首次发送后固定，迁移项目须单独核对旧数据清理。
- source_state 取 waiting、ready、partial、blocked、deleted，描述源状态。coverage 取 complete、partial、unknown，描述当前版本承诺字段的覆盖。节点 delivery_state 取 pending、sent、verified、uncertain、removed。首次发送前存储投影及哈希，已验证后仅保留哈希与对账所需字段。
- 规范化使用 RFC 8785 JSON，时间转 UTC 毫秒，节点按稳定键排序后计算 SHA-256。源快照由目标版本、映射版本、固定时间边界、节点键与摘要构成。排除游标轮询时间、重试次数和随机批次号。HMAC 的输入采用规范化 JSON 数组，按用途加 run、task、span 域前缀，若结果全零则附加递增计数重算。密钥轮换只作用于新映射，旧工单复用已保存的 session_ref。
- 先创建空表和索引，应用部署后默认关闭。首期以 enabled_from 过滤新运行，禁止迁移脚本批量回填历史。执行 pnpm db:generate 并检查生成 SQL，分别在空库和含旧会话的升级库测试。应用回退保留导出账本和删除记录，待远端清理完成后再评估撤表。

<a id="worker"></a>

### 5.4 发现与投影算法

1. 每个目标独立扫描 heartbeat_runs，使用 (finished_at, id) 稳定翻页。另按受管会话 (last_received_at, id) 和现有未完成任务重查迟到内容，P2 明细提交后将对应运行标为待重算。每页建议 100 条，写入本地任务与推进游标同事务。重叠回扫最近 30 分钟，另做每日保留期内分批查漏，覆盖延迟提交和只更新 finalized_at 的行。
2. 排除启用时间前启动、未登记、模拟、已删除、运行时超范围、任务上下文不匹配或跨公司数据。准入沿用注册时的证据。负责人转交后以历史会话的 ownerUserId 判读权限，复核事件发生时间未越过冻结边界。collectionPaused 或 uploadPaused 时暂停新增发送。删除任务为最高优先级。
3. 按 [运行状态枚举](../../packages/shared/src/constants.ts) 识别 queued、running、scheduled_retry 并继续等待。succeeded、failed、cancelled、timed_out、interrupted 要求 finishedAt 有效。缺失终态时间进入异常扫描，禁止用 Worker 当前时间补全。已结束且缺起点时仅生成终态单点，排除时长。
4. 有效终态后等全部相关会话 finalized，P2 已协商时再核对明细流封口。超过 finishedAt 加 15 分钟允许先生成部分覆盖。若当前未 finalized，按已确认的各流 ackSequence 截取同一数据库快照，晚到内容触发增量差异核对。
5. 用短只读一致性事务取白名单字段。phase 仅取受控阶段、状态和来源枚举，execution 仅取状态、occurredAt 和 observedAt。工具只从 managedContents 的 manifest 提取 kind、toolCallId、name 和关联键。禁止读取 managedParts、manifest 原文、evidence、terminal、正文、完整 contextSnapshot 或完整 usageJson。以受限 SQL 投影读取所需标量。
6. 对相同时刻的事件按来源流和序号稳定排序。跨流时间相同且状态冲突时记 unknown。阶段按会话、方法、阶段名和开始序号配对。重复开始而无明确结束时，前一实例标缺口。门禁状态优先于工作流观察值。计时沿用既有区间算法，终点固定在会话结束或运行结束中较早者。多会话的执行区间求并集，重叠冲突片段计 unknown。
7. 在短写事务中重查删除和策略版本，创建或复用映射，比较节点摘要。相同节点相同摘要跳过。已验证节点内容变化只追加具名修订事件，原用量不重复发送。错账须人工核对后按已验收的更正操作处理。并发快照按 trace_ref 串行提交，版本落后的任务转 superseded。

### 5.5 导出状态机与重试

| 当前状态 | 触发条件 | 下一状态和持久化动作 |
| --- | --- | --- |
| queued / retry_wait | 到达 next_at，目标有效，未删除，当前 run 无活跃租约 | sending，生成新 lease_token，写入 lease_until，attempt 加一 |
| sending | 请求返回成功且未报告拒收 | verifying，保存已提交节点 ID，等待索引可见 |
| sending | 连接中断、响应丢失、部分拒收或发送时租约过期 | verifying，标记 uncertain，先回读。部分拒收计数无法定位具体节点 |
| verifying | 已遍历全部页且预期集合、类型和用量匹配 | verified，写 verified_at 与核对数。来源 partial 继续保留缺口 |
| verifying | 可见性等待期内缺节点 | 继续 verifying，按 5、15、30、60 秒间隔查询，最长 10 分钟 |
| verifying | 仍缺节点或内容冲突 | 仅对已通过重复写入测试的目标重试缺失节点，其他进入 quarantined |
| sending / verifying | 确定可重试，或鉴权、契约、次数异常 | retry_wait、paused 或 quarantined，记录固定错误码和下次执行时间 |
| 任意非删除任务 | 策略撤销、源删除或到期 | superseded，禁止再次发送，另外创建 kind=delete 的高优先级任务 |

kind 取 trace、score、delete。删除任务复用领取与回读状态机，仅在目标端已不可见、关联评分已清理且在途请求已核对后设 verified。普通停止导出仍允许清理。彻底断开网络的急停状态要持续展示未完成删除数。

领取时按公司选取到期行，使用 FOR UPDATE SKIP LOCKED，随后锁定映射并重查同一映射的在途任务。所有更新带 jobId、lease_token 和当前状态条件，更新零行即停止。建议单租约 60 秒，每 20 秒续租，单次请求超时 10 秒。超时退避采用 0 至 min(900 秒, 5 秒乘 2 的重试次数次方) 的随机值，遵守更长的 Retry-After。核对轮询单独计数。禁止持有数据库事务等待外部网络。

<a id="api"></a>

### 5.6 Paperclip API 与页面行为

所有路径以 /api 为前缀。新接口沿用 [受管路由挂载规则](../../server/src/routes/dsp7-seats.ts)，使用现有会话读取校验和 no-store。GET 只查询本地投影。点击外链时重新校验授权及目标域名。运维动作写 activity_log，记录操作者、公司、会话、动作、结果和脱敏原因码。

| 方法与相对路径 | 授权及参数 | 响应 |
| --- | --- | --- |
| GET /companies/{companyId}/managed-sessions/{sessionId}/ai-trace | Board，执行时负责人或席位管理员。服务端查会话绑定的 run | 200，返回下方状态对象。未开启时 state=disabled，无权限的会话沿用 404 |
| GET /companies/{companyId}/managed-sessions/{sessionId}/ai-trace/link | 以上权限并满足项目读者策略，首期仅允许已授权管理员 | 200，返回临时计算的 url。目标未核验返回 409，禁止客户端指定跳转地址 |
| POST /companies/{companyId}/managed-sessions/{sessionId}/ai-trace/retry | 席位管理员，要求 Idempotency-Key 和 expectedRevision | 202，返回 jobId 与 state。重复请求复用处理中任务，过期版本、已删除、未启用或未解决冲突返回 409 |
| POST /agents/{id}/managed-sessions/{sessionId}/ai-events | P2，原 Agent 身份与设备绑定，需已协商 | 200，返回独立的 ackSequence 和 sealed。序号缺口或内容不一致返回 409 |
| POST /agents/{id}/managed-sessions/{sessionId}/receipts | 复用原接口，兼容添加 aiDetailsV1 可选对象 | 原有字段加 enabled、maxBytes、maxEvents 及各明细流 ackSequence、sealed。字段缺失视为关闭 |

状态响应示例中，verified 表示已发送节点完成核对，partial 表示源记录存在缺口，两者可同时出现。

```json
{
  "state": "verified",
  "coverage": "partial",
  "revision": 3,
  "expectedNodes": 18,
  "verifiedNodes": 18,
  "gapCodes": ["TOOL_RESULT_MISSING"],
  "verifiedAt": "2026-12-15T03:16:00Z",
  "canOpen": true,
  "canRetry": false
}
```

对外 state 取 disabled、waiting、syncing、verified、failed、deleted。queued、sending、verifying 和 retry_wait 合并为 syncing，paused 或 quarantined 映射为 failed 并带原因码。删除立即隐藏链接。无数据返回空计数或 null，避免将未知用量显示为零。revision 为映射上的单调版本，覆盖状态变化时递增。重试入口传递当前 revision，沿用平台同一身份的幂等记录或在任务表保存请求键摘要及请求版本，唯一范围为公司、操作者、会话和请求键。

错误响应使用平台已有错误包装，附受控 code。400 对应结构或时间无效，401 对应未登录，403 对应公司、角色或设备拒绝，404 对应会话不可见，409 对应状态冲突，413 对应超限。外部错误以 TARGET_AUTH、TARGET_UNAVAILABLE、REMOTE_MISMATCH、SOURCE_CONFLICT 等枚举展示，禁止透传供应商原始响应。

前端采用查询键 [managed-ai-trace, companyId, sessionId]。仅展开当前记录时加载，等待或同步中每 15 秒刷新，页面隐藏、折叠或进入终态后停止。切换会话取消上一请求并清理旧链接。重试后刷新本条记录，维持滚动位置、选中项和键盘焦点。禁用时隐藏入口，失败时保留原会话详情。外链使用独立页面及 noopener、noreferrer。

### 5.7 P2 客户端协议与恢复

新增明细采用每个受管会话一条独立有序上传流 ai-v1，主会话与子 Agent 来源通过事件内的 streamRef 区分。每条事件共享 envelope，payload 按 kind 严格校验。示例演示最后一批只有一个工具结束事件的请求体，标识均为模拟值。

```json
{
  "seat_id": "11111111-1111-4111-8111-111111111111",
  "machine_id": "22222222-2222-4222-8222-222222222222",
  "machine_fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "schema": "managed.ai-events/1",
  "streamId": "ai-v1",
  "events": [
    {
      "eventId": "33333333-3333-4333-8333-333333333333",
      "sequence": 18,
      "occurredAt": "2026-12-15T03:12:37Z",
      "kind": "tool.end",
      "payload": {"streamRef": "main", "callRef": "t_9c45", "outcome": "ok"}
    }
  ],
  "endSequence": 18
}
```

| kind | payload 必填内容 | 处理方式 |
| --- | --- | --- |
| runtime.bound | product、bundleDigest、activeBundleDigest、method、receiptRef | 从实际启动回执提取，摘要限 64 位小写十六进制。无法验证时省略该事件并记录缺口 |
| generation.final | 第 4.2 节模型对象 | 消息收敛后写一次。流式块按来源与消息 ID 合并，稳定业务键重复但内容冲突时隔离 |
| tool.start / tool.end | streamRef、callRef，加工具枚举或 outcome | outcome 仅允许 ok、error、cancelled、unknown。可验证的起止才计算耗时 |
| agent.link | streamRef、parentStreamRef、parentCallRef | 同会话绑定，拒绝自环、循环和跨 run 关联 |
| coverage.gap | code、count | 只接受已登记原因及非负整数，保留无法定位来源的计数 |

将已归并的事件、稳定 eventId、序号与独立解析游标在同一 SQLite 事务中落盘。原采集不等待可选队列成功。独立队列失败时保留最后确认位置，允许按已登记来源恢复。建议每批最多 100 条、256 KiB，单条最多 16 KiB，原始输入按 UTF-8 字节计。每个事件的 sequence 从 1 连续递增。正常批次省略 endSequence，空流允许以空数组和 endSequence=0 封口。

服务端事务内锁明细流，检查公司、设备、负责人、暂停、删除、原受管补传期限和冻结边界。原会话 finalized 后仅允许已协商明细按独立游标补齐，原 events 仍执行自身封口规则。补传上限沿用会话结束时间或运行结束时间起七天，且不得越过本方案保留期。相同序号和摘要返回现有 ACK，缺口返回 expectedSequence，摘要冲突拒绝整批。仅在 endSequence 等于连续 ACK 时封口。封口后只允许相同已确认批次重放。客户端仅清理已收到持久 ACK 的本地记录。原会话删除时清理可选明细及本地待传队列。

## 6. 权限、部署与运维

**默认白名单**包括项目内化名、运行状态、时间、枚举化阶段及工具名、批准的模型名、版本摘要、分项用量、覆盖状态和错误类别。不得外发原始 JSONL、PTY、正文分片、提示词、模型回复、推理文本、工具参数和输出、代码、文件路径、附件、连接串、密钥、用户姓名或自由文本错误。自定义工具名和阶段名映射到登记枚举，未识别值统一标为 other。

Langfuse 项目读取权限可能宽于 Paperclip 的会话本人或管理员权限。首期将 Langfuse 项目限定给有权查看全部试点会话的管理员。普通用户在 Paperclip 读取自己的摘要。放开链接前应验证直接复制 URL 后的权限。若需要个人级隔离，采用独立项目或通过 Paperclip 鉴权后提供受限查询。禁止公开分享 Trace。

删除或撤销授权时，先阻断后续发送和补传，再按映射删除远端 Trace、评分与派生副本，回读确认并留存无正文审计记录。保留删除标记以拦截历史重放。试点建议元数据保留 30 天，上限受源系统策略约束。上线前验证实际版本的删除能力、备份过期和恢复后重放删除标记的流程。

- 隔离试点可用官方 Compose，生产按运维能力选择现有容器平台或 Helm。只开放受控入口，替换默认口令，数据库、Redis 和对象存储使用内网访问。确认所选版本的许可证及企业功能边界。内网环境检查默认出站配置。
- 按公司配置启用范围、起始时间、席位、方法、目标项目和密钥引用。提供全局急停和单项目停用，密钥轮换后用合成数据验证写入及查询。按需分离写入与查询身份。
- 容量以试点实测为准。每日节点数约为每日运行数乘每次运行平均节点数。分别测量 ClickHouse 每日增量、对象存储增长和队列峰值，再按保留天数、副本和备份测算。恢复演练需覆盖 PostgreSQL、ClickHouse、对象存储及导出游标。
- 监控待导出数、最老任务年龄、回读延迟、缺口率、关联率、去重冲突、用量差异及拒绝原因。建议正常情况下已完成补传的运行 95% 在 5 分钟内可回读。超过 15 分钟排查积压，发现跨公司数据或正文泄漏立即停用相应出口。

### 6.1 配置与停用语义

建议由部署配置提供全局开关、允许访问的端点别名和 Worker 参数。每家公司维护独立的目标记录。首期通过受审计的运维命令校验并写入配置，提交时使用 revision 做乐观锁。配置示例只含引用名。

```json
{
  "environment": "pilot",
  "projectRef": "base-pilot",
  "endpointRef": "langfuse-intranet",
  "secretRef": "vault/observability/base-pilot",
  "enabled": true,
  "enabledFrom": "2026-12-16T00:00:00Z",
  "scope": {
    "mode": "allowlist",
    "seatIds": ["11111111-1111-4111-8111-111111111111"],
    "runtimeKinds": ["claude"],
    "detailEnabled": false,
    "retentionDays": 30
  }
}
```

- 全局导出默认关闭。启动时验证项目唯一性、密钥可解析、TLS 信任、目标域名、目标环境、保留期、名单与公司归属。只有显式 mode=company 时可自动纳入新席位。运行时来自可信登记或启动回执，未知时可单独设为仅允许通用元数据，禁止据模型名称推断运行时。
- 暂停采集、暂停上传和暂停导出分别记录原因。暂停期间隐藏新明细并冻结新发送，恢复时重新校验范围。撤销导出授权须进入清理流程。密钥轮换保留原项目和 ID 映射，切换项目前先完成旧目标清理。
- 每个目标建议最多 2 个并发请求，单批上限 128 个节点或 512 KiB，任一条件先到即切分。起步采用每目标最多 1 万个待处理任务的软上限，达到上限暂停该目标的普通扫描并告警。删除队列独立保留配额。以上参数由试点压测调整。

### 6.2 删除竞态与审计

人工删除与自动到期分别从原 control 和 expireSessionBodies 路径触发。沿用源会话 deletedAt 作为优先级最高的标记。清理器独立扫描删除标记、来源缺失、授权撤销和到期记录。即使 Worker 停机，恢复后也应先清理再恢复普通任务。已删除会话的残留 phase 或 execution 数据不得触发重建。

1. 在本地事务中更新映射 deleted_at、撤销未发送任务并写删除任务。为防止重复，删除任务键包含目标、Trace ID 与删除代次。页面立即禁止打开链接。
2. 移除待发投影及明细，保留完成远端清理所需的化名、目标和评分 ID。等待已发请求结束或租约超时，按项目删除关联评分和 Trace。
3. 回读确认节点与评分均不可见，间隔一个目标端最大实测索引延时再查一次，在途晚写命中则重新删除。403、超时或项目不可达均保持待清理并告警。保留期内的日巡检复查删除标记，防止备份恢复后数据复活。
4. 审计动作使用 managed_ai.target_changed、managed_ai.retry、managed_ai.erase_requested、managed_ai.erase_verified。记录原策略版本、操作主体、目标引用、时间及结果码，禁止写入正文、密钥或原始错误。删除标记至少覆盖源数据可重放期限和备份恢复窗口。

<a id="tests"></a>

## 7. 验收、灰度与回滚

先在独立 Claude 配置目录和测试项目运行官方 Stop Hook，使用虚构工单和合成文件，记录它能识别的轮次、工具、模型与用量。随后以同一测试场景验证 Bridge 路径。两者写入不同项目，以原始测试记录为核对基准。禁止把官方全量 Hook 写入共享配置，避免同时上报同一批数据。

| 测试场景 | 验收依据 |
| --- | --- |
| 正常执行、失败、取消、超时、返工重开 | 每个受管 run 唯一对应一条 Trace，工单能聚合重试，阶段重开保留独立记录，终态与 Paperclip 一致 |
| 两个并发 run、子 Agent、流式多次更新 | 原生来源、消息和工具可逐项核对，跨 run 错配为零，重复计费为零。无法证实的父关系显示未知 |
| 人工提问、权限等待、终端断开和重新连接 | 等待与未知区间和 Paperclip 一致，未将等待写作人工投入或模型生成时长 |
| 断网、响应丢失、Worker 崩溃、乱序和重放 | 原 ACK、续租、计时、知言和交付流程正常。恢复后按节点回读核对，重复提交不增加用量 |
| 主文件缺失、无 Stop、无结束边界、老客户端 | 缺失可见，不虚构工具成功、耗时或零费用。旧协议可继续运行 |
| 两公司、同公司不同所有者、泄漏诱饵和删除 | 越权读取与写入均失败，模拟密钥及正文未进入外发批次和日志。删除后回读为空，重放无法复活 |
| 组合升级、降级和原工单续跑 | 每次运行各自保存启动时的组合摘要，无法确认的显示未知。升级前后的运行都能查到 |
| 模型用量和网关对账 | 逐项核对普通输入、输出、缓存读写及计价规则，完整样本差异为零。部分样本单列缺口与覆盖率 |

**推广顺序**。先选一个公司、一个席位、一种受管方法，验证最小版本。再加入另一操作系统和并发子 Agent，最后在基础平台与 DSP 分别验证各自产品组合。建议每个试点产品至少核对 20 个完整 run，并单独覆盖上述故障场景。任一跨公司串单、敏感字段外发、重复计费或业务流程受阻均暂停扩大范围。

**回滚顺序**。关闭对应项目的导出与链接，暂停重试，保留游标和待核对 ID。若故障来自二期采集，关闭明细能力协商，必要时回退已验证的 Bridge 和 Harness 组合。核对受管会话、ACK、许可、知言和原用量统计，修复后先重放隔离样本，再按已核对范围恢复。回滚不要求删除原业务记录。

### 7.1 开发验收用例

测试数据仅使用隔离项目和虚构内容。每次记录代码提交、CLI 版本、Bridge 包摘要、运行组合、源事件数量、目标节点 ID 集合、核验时间及缺口。对照测试同时记录关闭导出时的基线。

| 编号与层次 | 准备与操作 | 必须观察到的结果 |
| --- | --- | --- |
| T01 路由 | 同公司 A 为执行时负责人，B 为另一普通用户，C 为管理员。再用跨公司和 Agent 身份读取同一记录 | A 可查摘要，B 返回 404，跨公司与 Agent 读取被拒，只有满足项目策略的 C 可获得链接 |
| T02 资格 | 启用一个席位，分别运行受管任务、个人 CLI、模拟回放和启用前已开始任务 | 仅第一条产生映射。默认模式新席位不自动纳入，切换公司模式后仅新运行生效 |
| T03 纯函数 | 同一任务两次 run，首次失败，第二次成功。输入顺序打乱后重复投影 | 同一 Session、两个 Trace，源键与节点哈希稳定。失败次数 1，交付结论仍取业务结果 |
| T04 计时 | 会话从 0 到 200 秒，0 秒记录 executing，40 秒记录 waiting，160 秒记录 executing，采集时钟同步 | 执行 80 秒，等待 90 秒，未知 30 秒，覆盖率 85%。验证 90 秒证据窗口 |
| T05 用量 | 主流同一消息分两行，输入均 100，输出 12 和 20，缓存读 40、写 5。子流另一消息输入 30、输出 7，另有主流 sidechain 副本 | 两个 Generation，普通输入 130、输出 27、缓存读 40、缓存写 5。重放三次仍一致 |
| T06 明细协议 | ACK=17，上传第 18 条后丢弃响应，再发同批、同序异文和第 20 条 | 同批重放返回 ACK=18，异文 409，跳号 409 且 expectedSequence=19。原 v1 ACK 与 finalize 不受影响 |
| T07 并发 | 两个 Worker 同时领取同一任务，第一个发送后异常退出，租约到期后第二个接手 | 第二个先回读，已存在节点不重发，旧租约更新零行，重复计费为零 |
| T08 分页 | 模拟第一页 20 条、第二页 0 条且有游标、第三页 3 条 | 回读集合为 23 条。循环游标或缺页不允许标 verified |
| T09 清理 | 在 OTLP 请求已发出但未返回时删除会话，之后模拟晚写和备份恢复 | 页面隐藏链接，删除任务再次清理晚写节点，重放不恢复已删除 Trace |
| T10 隐私 | 在提示词、工具输出、路径、阶段备注和网关错误放不同的合成标记 | 捕获 OTLP、数据库临时投影、日志、队列和审计输出，标记命中数为零 |
| T11 兼容 | 旧 Bridge 配新服务端、新 Bridge 配旧服务端、双新但能力关闭、双新且开启 | 前三组只走原协议，第四组独立收发明细。断开明细端点仍可完成原运行 |
| T12 实机 | Mac 和 Windows 分别跑成功、取消、子 Agent 并发与人工等待，核对实际插件及组合摘要 | 每一项保留真实 run、席位版本、源对账和远端回读证据。缺测平台单独列出 |
| T13 故障 | 注入 429、401、503、部分拒收、网络中断和错误项目 | 分别验证限流、项目暂停、退避、回读和隔离。其他公司的任务能正常推进 |
| T14 质量 | 同一交付对象重复上报评分、评审更正、缺少版本绑定 | 重复记录去重，更正后只取有效版，缺少绑定的结果只参与工单统计 |

### 7.2 开发批次与放行条件

1. **数据库与纯函数**。先完成资格判断、投影和表迁移，使用 Vitest 固定 T02 至 T05，PostgreSQL 覆盖租约和并发。复查迁移不改旧会话及现有计费记录。
2. **服务端与联调**。跑 T01、T07 至 T10、T13。先用模拟端点验证错误分支，再用固定版本的内网测试项目验证接收、可见性、重放、评分和删除。凭据失效、跨公司越权或相同节点重复计费任一未通过即停止扩大范围。
3. **页面与试点**。为 ManagedSessionPanel 增加选择切换、按需加载、权限变化和重试反馈测试。用实际工单详情和执行记录入口验证链接与回读。发布前运行 pnpm check:token-gates，按仓库要求完成 pnpm -r typecheck、pnpm test:run、pnpm build。
4. **Bridge 灰度**。执行 T06、T11 和 T12，先发布支持可选字段的服务端，再按测试席位发客户端和 Harness 组合。兼容性或原业务时序异常时关闭明细协商，复测旧版流程。
5. **运营验收**。执行 T14，对照试点前后的任务完成、原有 ACK 延迟、计时覆盖和导出延迟。记录样本数、实际分位值、失败明细和无法核验项。指标未达到第 6 节目标时定位瓶颈，再决定是否扩大范围。

## 8. 后续质量评测

第一批采用可以从现有业务记录复核的指标，例如首次评审通过率、返工次数、门禁失败率及每次通过验收的交付所消耗的 Token。明确工单、运行和评审版本三个分母，分别列出仍在等待、证据缺失和未完成项。按产品、方法、模型及实际组合分组，避免将任务难度变化直接归因于版本升级。

语义评测单独建立脱敏数据集，保留样本来源、预期输出、评分规则与审核人。固定同一组样本对比两个组合版本，先跑确定性检查，再对抽样结果做人工复核。LLM 评分单独记录评审模型与规则版本。评测结果用于版本评审，正式门禁和交付结论仍由现有系统判定。

### 8.1 评分版本与统计口径

| 指标 | 分子与分母 | 去重与缺失处理 |
| --- | --- | --- |
| 首次评审通过率 | 首次有效评审通过的交付对象数 / 已有首次有效评审结论的对象数 | 按交付对象及提交版本关联评审，撤销记录剔除，待评审单列 |
| 返工次数 | 同一工单内有效的退回事件数 | 按评审业务事件 ID 去重，普通会话重试不计返工 |
| 门禁失败率 | 失败的门禁执行实例数 / 有通过或失败结论的实例数 | 重开后生成新实例，跳过、观察及缺失单列 |
| 每次验收通过的 Token 消耗 | 已验收工单对应的全部有效 run 分项 Token 合计 / 用量完整的已验收工单数 | 分子分母限同一完整样本集，包含返工运行，按四项分别报告，另报覆盖率 |

评分写入前根据公司、交付对象、版本、评审事件及指标生成稳定评分 ID，保存来源修订号。相同修订重复到达直接核对，旧修订拒绝覆盖新结果。业务更正时以已确认的远端更新语义处理，无法原位修订时先撤销旧评分并回读，再提交新版。对同一评审对象只汇总当前有效记录。任意一次撤销或写入失败均保留待核对标记。

## 9. 参考实现与上线前确认项

- [Langfuse 官方 Claude Code 集成](https://langfuse.com/integrations/developer-tools/claude-code) · [官方 Hook 源码](https://github.com/langfuse/langfuse-docs/blob/main/content/integrations/developer-tools/claude-code.mdx)。官方按 Stop 增量读 transcript 并按原生会话聚合，适合核对解析结果。
- [doneyli 部署模板](https://github.com/doneyli/claude-code-langfuse-template) · [tyvem 流式归并与 outbox](https://github.com/tyvem/claude-code-langfuse-hook)。可参考流式合并和本地缓存。后者存在远端送达确认前删除本地条目的路径，生产方案使用独立回读确认。
- [OTLP 接入](https://langfuse.com/integrations/native/opentelemetry) · [v4.96.0 接收端](https://github.com/langfuse/langfuse/tree/v4.96.0/web/src/pages/api/public/otel/v1/traces) · [自托管](https://langfuse.com/self-hosting) · [许可范围](https://github.com/langfuse/langfuse/blob/v4.96.0/LICENSE)。v4.96.0 为前期源码分析基线，部署前固定兼容版本并验证属性映射、回读、删除和重放行为。
- [Paperclip 受管会话设计](2026-10-21-managed-session-observability.md) · [Bridge 启动入口](../../integrations/dsp7-bridge/outbound.py) · [Claude 本地适配器](../../packages/adapters/claude-local/src/server/execute.ts)。实施前核对试点实际启动路径、安装回执和管理权限，记录测试时使用的 CLI、Bridge、Harness 与服务端版本。
