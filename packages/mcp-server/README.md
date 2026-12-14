# Paperclip MCP Server

Model Context Protocol server for Paperclip.

This package is a thin MCP wrapper over the existing Paperclip REST API. It does
not talk to the database directly and it does not reimplement business logic.

## Authentication

The server reads its configuration from environment variables:

- `PAPERCLIP_API_URL` - Paperclip base URL, for example `http://localhost:3100`
- `PAPERCLIP_API_KEY` - bearer token used for `/api` requests
- `PAPERCLIP_COMPANY_ID` - optional default company for company-scoped tools
- `PAPERCLIP_AGENT_ID` - optional default agent for checkout helpers
- `PAPERCLIP_RUN_ID` - optional run id forwarded on mutating requests

Inside an active heartbeat, Paperclip also injects `PAPERCLIP_RUNTIME_TOOLS_*` variables. They enable the run-scoped `connections_search` and `connection_request` tools and expire with the run.

## Usage

```sh
npx -y @paperclipai/mcp-server
```

Or locally in this repo:

```sh
pnpm --filter @paperclipai/mcp-server build
node packages/mcp-server/dist/stdio.js
```

## Tool Surface

Run-scoped connection tools:

- `connections_search`
- `connection_request`

Read tools:

- `paperclipMe`
- `paperclipInboxLite`
- `paperclipListAgents`
- `paperclipGetAgent`
- `paperclipListIssues`
- `paperclipGetIssue`
- `paperclipGetHeartbeatContext`
- `paperclipListComments`
- `paperclipGetComment`
- `paperclipListIssueApprovals`
- `paperclipListDocuments`
- `paperclipGetDocument`
- `paperclipListDocumentRevisions`
- `paperclipListProjects`
- `paperclipGetProject`
- `paperclipGetIssueWorkspaceRuntime`
- `paperclipWaitForIssueWorkspaceService`
- `paperclipListGoals`
- `paperclipGetGoal`
- `paperclipListApprovals`
- `paperclipGetApproval`
- `paperclipGetApprovalIssues`
- `paperclipListApprovalComments`

Write tools:

- `paperclipCreateIssue`
- `paperclipUpdateIssue`
- `paperclipCheckoutIssue`
- `paperclipReleaseIssue`
- `paperclipAddComment`
- `paperclipSuggestTasks`
- `paperclipAskUserQuestions`
- `paperclipRequestConfirmation`
- `paperclipUpsertIssueDocument`
- `paperclipRestoreIssueDocumentRevision`
- `paperclipControlIssueWorkspaceServices`
- `paperclipCreateApproval`
- `paperclipLinkIssueApproval`
- `paperclipUnlinkIssueApproval`
- `paperclipApprovalDecision`
- `paperclipAddApprovalComment`

Escape hatch:

- `paperclipApiRequest`

`paperclipApiRequest` is limited to paths under `/api` and JSON bodies. It is
meant for endpoints that do not yet have a dedicated MCP tool.

## 在席位电脑上通过 MCP 接入

## 1. 准备席位电脑

安装 Node.js 24.11 或更高版本、Git 和 Python 3.9 或更高版本。Windows 使用原生 Python 3.10 或更高版本，并在该解释器中执行 `python -m pip install "pywinpty>=2.0.15,<4"`。准备好与邀请运行器匹配的本机环境和 Harness 仓库。

## 2. 在 Agent 中配置 npx

将下列 stdio 服务加入 Agent 的 MCP 配置。首次启动时，npx 会从公司内网 npm 私服下载智研 MCP。席位电脑需要能访问私服及智研平台。

```json
{
  "mcpServers": {
    "zhiyan": {
      "command": "npx",
      "args": [
        "-y",
        "--registry",
        "http://10.60.44.127:8083/nexus3/repository/npm-group/",
        "@zhiyan/mcp@0.1.0"
      ],
      "env": {
        "PAPERCLIP_API_URL": "http://10.60.43.53:3100"
      }
    }
  }
}
```

构建机可用 `python3 packages/mcp-server/seat/pack-npm.py ui/public/paperclip-seat-mcp.zip` 从待发布便携包生成 npm tarball。

在 MCP 进程的私密环境变量中提供所需凭证。首次接入可以使用 `PAPERCLIP_SEAT_INVITE`，值为网页命令中 `--code` 或 `-Code` 后面的完整 `邀请ID:一次性码`。有签发权限的管理员也可以配置自己的 `PAPERCLIP_SEAT_BOARD_KEY`，通过 `seat_owner_options` 和 `seat_issue_invite` 为当前电脑签发邀请。Agent 使用邀请编号调用接入工具。本机以当前系统用户的私有文件保存待处理请求，成功后清除其中的邀请码与恢复密钥。通知配置需要负责人或管理员的 Board API Key，可使用已登录的 CLI 通过 `paperclipai token board create` 签发。仅提供邀请码也能接入、登记 Harness 和查询平台心跳。

例如，可以对 Agent 说：

> 检查这台电脑是否已经接入平台。用已有邀请接入 /work/my-harness，并启用登录后自动上线。把这个仓库登记为研发 Harness，然后查一下平台看到的心跳。

- `seat_inspect` 列出当前网站在本机的已登记席位和接入操作；无法读取的配置路径列在 unreadableConfigs。传入绝对路径、kind 和 profile 可在接入前核验仓库能力。
- `seat_enroll` 接受仓库路径和名称。使用刚签发的邀请时传入 invitationId。已有席位可用 seatId 恢复安装，沿用原身份。立即返回 operationId 和排队状态。
- `seat_enrollment_status` 按 operationId 查询 queued、running、succeeded、failed 或 interrupted。MCP 重连后仍可查询，编号丢失可用 seat_inspect 找回。对 failed 或 interrupted 传 retry=true 可继续原操作。成功回执中的 enrollmentOutcome 为 created、reused 或 recovered；online 为 false 或 null 时可用 seat_status 继续核验。已被服务端消费的新版接入事务可在邀请到期后凭原电脑上的私有记录恢复。
- `seat_register_harness` 使用 seatId 和本机目录登记 development、analysis 或 qa 能力。服务端继续校验修订、身份和运行状态。
- `seat_notification_options` 列出可用机器人，选定 botId 后可检索该企业的人员和群。ownerUserId 可用于匹配席位负责人绑定的钉钉账号。
- `seat_configure_notifications` 接受 dingtalk、reminderMinutes、escalationMinutes 中需要更改的字段。传入 dingtalk 时需提供完整目标，传 null 可关闭钉钉通知。
- `seat_status` 返回平台最近心跳及 Harness 登记回执。有负责人凭证时同时读取通知设置。
