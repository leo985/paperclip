import { z } from "zod";

export const seatUpgradeRequestSchema = z.object({ requestId: z.string().uuid(), targetSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const seatUpgradeDiagnosticLabels = {
  entry_missing: "缺少本机升级入口",
  launch_failed: "无法启动本机升级进程",
  attempt_interrupted: "升级进程中断或未能留下执行结果",
  receipt_unreadable: "无法读取本机版本回执",
  version_mismatch: "安装结束后本机版本与目标版本不一致",
  target_changed: "下载时网站发布版本已变化",
  package_checksum: "安装包摘要校验失败",
  package_contents: "安装包内容校验失败",
  package_directory: "本机安装目录校验失败",
  http_error: "网站请求失败",
  dns_error: "网站地址解析失败",
  connection_refused: "网站连接被拒绝",
  connection_timeout: "网站连接或读取超时",
  certificate_error: "网站 HTTPS 证书校验失败",
  connection_reset: "网站连接被重置",
  network_error: "网站网络连接失败",
  file_missing: "本机所需文件或 Harness 目录缺失",
  permission_denied: "本机权限不足",
  config_invalid: "本机配置无效或席位登记不完整",
  dependency_missing: "接入桥或 Harness 依赖缺失",
  task_conflict: "计划任务指向其他客户端目录",
  task_check: "核验计划任务路径失败",
  task_backup: "备份旧计划任务失败",
  task_remove: "停止并移除计划任务失败",
  task_stop: "停止计划任务失败",
  task_start: "启动计划任务失败",
  idle_check: "核验本机空闲状态失败",
  service_stop: "停止旧后台服务失败",
  service_install: "后台服务安装或启动失败",
  launcher_update: "更新本机命令入口失败",
  recovery_required: "升级或迁移需要恢复",
  rollback_failed: "后台服务回退失败",
  unknown_error: "升级进程失败，未识别到具体错误",
} as const;

const diagnosticEvents = Object.keys(seatUpgradeDiagnosticLabels) as (keyof typeof seatUpgradeDiagnosticLabels)[];
const seatUpgradeDiagnosticSchema = z.object({
  events: z.array(z.enum(diagnosticEvents)).min(1).max(12),
  exitCode: z.number().int().min(-2147483648).max(4294967295).optional(),
  httpStatus: z.number().int().min(400).max(599).optional(),
  windowsError: z.string().regex(/^0x[0-9a-f]{8}$/).optional(),
}).strict();

export type SeatUpgradeDiagnostic = z.infer<typeof seatUpgradeDiagnosticSchema>;
export const seatUpgradeResultSchema = z.discriminatedUnion("status", [
  seatUpgradeRequestSchema.extend({ status: z.literal("failed"), diagnostic: seatUpgradeDiagnosticSchema.optional() }),
  seatUpgradeRequestSchema.extend({ status: z.literal("installed") }),
  seatUpgradeRequestSchema.extend({ status: z.literal("deferred") }),
]);
export interface SeatUpgradeRequest {
  requestId: string;
  targetSha256: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
  status: "queued" | "claimed" | "verifying" | "succeeded" | "failed" | "cancelled" | "expired";
  message: string;
  updatedAt: string;
  diagnostic?: SeatUpgradeDiagnostic;
}
