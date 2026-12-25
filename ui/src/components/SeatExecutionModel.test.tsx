// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { dsp7SeatsApi, type RegisteredSeat } from "@/api/dsp7-seats";
import { SeatExecutionModel } from "./SeatExecutionModel";
import type { SeatModelSettings } from "@paperclipai/shared";

vi.mock("@/api/dsp7-seats", () => ({dsp7SeatsApi:{modelSettings:vi.fn(), saveModel:vi.fn(), testModel:vi.fn()}}));

it("keeps the saved key private, verifies the saved revision, requires a new key on URL changes and restores local mode",async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
  const el=document.createElement("div");
  document.body.append(el);
  const root=createRoot(el);
  const seat={name:"开发",agentId:"seat-a",presence:{capabilities:["seat-model-v1"]}} as unknown as RegisteredSeat;
  const key=["seat-execution-model","org",seat.agentId];
  const initial:SeatModelSettings={mode:"local",runtime:"claude",revision:0,hasKey:false,checkStatus:"none"};
  client.setQueryData(key,initial);
  const saved:SeatModelSettings={...initial,revision:1,mode:"custom",model:"test-model",baseUrl:"https://relay.example",hasKey:true};
  vi.mocked(dsp7SeatsApi.saveModel).mockResolvedValueOnce(saved).mockResolvedValueOnce({...initial,revision:2});
  vi.mocked(dsp7SeatsApi.testModel).mockResolvedValue({...saved,checkStatus:"valid"});
  const button=(name:string)=>Array.from(el.querySelectorAll("button")).find(b=>b.textContent===name)!;
  const input=(selector:string)=>el.querySelector<HTMLInputElement>(selector)!;
  const change=(selector:string,value:string)=>act(()=>{
    const field=input(selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field,value);
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
  async function click(target:HTMLElement) {
    await act(async()=>{target.click();await new Promise(resolve=>setTimeout(resolve,15));});
  }
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><SeatExecutionModel companyId="org" seat={seat}/></QueryClientProvider>));
    await click(input('[type=checkbox]'));
    change('[type=url]',saved.baseUrl!);
    change('input:not([type]),input[type=text]',saved.model!);
    expect(button("保存执行模型").disabled).toBe(true);
    change('[type=password]',"fixture-api-key");
    await click(button("保存执行模型"));
    expect(dsp7SeatsApi.saveModel).toHaveBeenCalledWith("org","seat-a",expect.objectContaining({expectedRevision:0,model:saved.model,apiKey:"fixture-api-key"}));
    expect(input('[type=password]').value).toBe("");
    expect(JSON.stringify(client.getQueryData(key))).not.toContain("fixture-api-key");
    await click(button("测试连接"));
    expect(dsp7SeatsApi.testModel).toHaveBeenCalledWith("org","seat-a",1);
    expect(el.textContent).toContain("连接成功");
    change('[type=url]',"https://other.example");
    expect(button("保存执行模型").disabled).toBe(true);
    expect(button("测试连接").disabled).toBe(true);
    await click(input('[type=checkbox]'));
    await click(button("保存执行模型"));
    expect(dsp7SeatsApi.saveModel).toHaveBeenLastCalledWith("org","seat-a",{mode:"local",expectedRevision:1});
    expect(el.textContent).toContain("沿用本机配置");
  } finally {await act(async()=>root.unmount());client.clear();el.remove();}
});
