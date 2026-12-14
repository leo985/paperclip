// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect,it,vi } from "vitest";
import { SeatDoctorModelSettings } from "./SeatDoctorModelSettings";
const mocks=vi.hoisted(()=>({read:vi.fn(),save:vi.fn(),check:vi.fn()}));
vi.mock("@/lib/router",async()=>import("react-router-dom"));
vi.mock("@/hooks/useManagementAccess",()=>({useManagementAccess:()=>({isInstanceAdmin:true})}));
vi.mock("@/api/dsp7-seats",()=>({dsp7SeatsApi:{doctorModel:mocks.read,saveDoctorModel:mocks.save,testDoctorModel:mocks.check}}));
it("loads the instance settings without revealing credentials and tests the saved model",async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  mocks.read.mockResolvedValue({endpoint:"https://model.example/v1/chat/completions",model:"fixture",hasKey:true,revision:1});
  mocks.check.mockResolvedValue({ok:true,message:"模型连接成功，问诊格式校验通过"});
  const el=document.createElement("div"),root=createRoot(el);
  try{
    await act(async()=>root.render(<MemoryRouter><SeatDoctorModelSettings/></MemoryRouter>));
    expect(el.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("https://model.example/v1/chat/completions");
    expect(el.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    const button=[...el.querySelectorAll("button")].find(b=>b.textContent==="测试已保存的连接")!;
    await act(async()=>button.click());
    expect(mocks.check).toHaveBeenCalledWith();
    expect(el.textContent).toContain("模型连接成功，问诊格式校验通过");
    expect(mocks.save).not.toHaveBeenCalled();
  }finally{await act(async()=>root.unmount());}
});
