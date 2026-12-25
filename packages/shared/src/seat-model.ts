import { z } from "zod";

export const seatModelRevisionSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
}).strict();

const endpoint = z.string().trim().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !!url.hostname &&
      !url.username && !url.password && !/\/v1\/messages\/*$/i.test(url.pathname) && !/[?#\\\s]/.test(value);
  } catch { return false; }
}).transform(value => value.replace(/\/+$/, ""));

export const seatModelSaveSchema = z.discriminatedUnion("mode", [
  seatModelRevisionSchema.extend({mode: z.literal("local")}),
  seatModelRevisionSchema.extend({
    mode: z.literal("custom"),
    baseUrl: endpoint,
    model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/),
    effort: z.enum(["low", "medium", "high", "max"]).optional(),
    apiKey: z.string().trim().min(1).max(8192).regex(/^[!-~]+$/).optional(),
  }),
]);
export type SeatModelSave = z.infer<typeof seatModelSaveSchema>;
export const seatModelResultSchema = z.object({
  checkId: z.string().uuid(), revision: z.number().int().positive(),
  status: z.enum(["valid", "authentication", "network", "protocol", "rejected"]),
});
export interface SeatModelSettings {
  runtime: "claude" | "deepseek";
  mode: "local" | "custom";
  revision: number;
  model?: string;
  baseUrl?: string;
  effort?: "low" | "medium" | "high" | "max";
  hasKey: boolean;
  checkStatus: z.infer<typeof seatModelResultSchema>["status"] | "pending" | "timeout" | "none";
  checkedAt?: string;
}
