import { api } from "./client";
import type { ManagedSession, ManagedSessionDetail, ManagedContent, SeatMonthlyReport, SeatPeriodReport, SeatWorkSchedule } from "@paperclipai/shared";
export const managedSessionsApi={
  list:(companyId:string,taskId:string)=>api.get<ManagedSession[]>(`/companies/${companyId}/issues/${taskId}/managed-sessions`),
  detail:(companyId:string,id:string)=>api.get<ManagedSessionDetail>(`/companies/${companyId}/managed-sessions/${id}`),
  messages: (companyId: string, id: string, cursor = 0, view?: "conversation" | "terminal") => {
    const query = new URLSearchParams(view ? { order: "latest", view } : { after: String(cursor) });
    if (view === "terminal") query.set("limit", "15");
    if (view && cursor) query.set("before", String(cursor));
    return api.get<{ items: ManagedContent[]; next: number | null }>(
      `/companies/${companyId}/managed-sessions/${id}/messages?${query}`,
    );
  },
  body:(companyId:string,id:string,contentId:string,from=0)=>api.get<{parts:Array<{partIndex:number;data:string}>;next:number|null;revision:string}>(`/companies/${companyId}/managed-sessions/${id}/messages/${contentId}?from=${from}`),
  control:(companyId:string,id:string,action:string)=>api.post<{ok:boolean}>(`/companies/${companyId}/managed-sessions/${id}/control`,{action}),
  report:(companyId:string,period:string,date:string)=>api.get<SeatPeriodReport>(`/companies/${companyId}/managed-seat-report?period=${encodeURIComponent(period)}&date=${encodeURIComponent(date)}`),
  monthlyDelivery: (companyId: string, month: string) => api.get<SeatMonthlyReport>(
    `/companies/${companyId}/managed-seat-report/monthly-delivery?${new URLSearchParams({ month })}`,
  ),
  updateWorkSchedule:(companyId:string,schedule:SeatWorkSchedule)=>api.put<SeatWorkSchedule>(`/companies/${companyId}/managed-seat-report/work-schedule`,schedule),
};
