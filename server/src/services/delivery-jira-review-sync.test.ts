import { describe, expect, it, vi } from "vitest";
import type { DeliveryStageRecord } from "@paperclipai/shared";
import { deliveryQuestionReply, recordFormalDeliveryComment, recordSeatReview } from "./delivery-jira-review-sync.js";

const stage = {taskId:"design-review",jiraKey:"PROJ-2",parentKey:"PROJ-1",stage:"design"} as DeliveryStageRecord;
const draft = () => ({key:stage.jiraKey,fields:{parent:{key:stage.parentKey},issuetype:{name:"设计评审"},assignee:{name:"reviewer"},
  status:{name:"处理中"},customfield_14608:"",customfield_14610:{name:"reviewer"}},changelog:{histories:[] as {author:{name:string};items:{field:string;toString:string}[]}[]}});
function finish(row:ReturnType<typeof draft>,text:string) {
  row.fields.status.name="已完成";row.fields.customfield_14608=text;
  row.changelog.histories.push({author:{name:"reviewer"},items:[{field:"status",toString:"已完成"}]});
}
describe("seat-authored Jira review",()=>{
  it("reconciles a lost transition reply and records the current Jira result once",async()=>{
    const row=draft();let writes=0;
    const call=vi.fn(async(path:string,body?:object)=>{
      if(path==="/myself")return {name:"reviewer"};
      if(path.endsWith("expand=transitions.fields"))return {transitions:[{id:"31",to:{name:"已完成"},fields:{customfield_14608:{name:"结果描述"}}}]};
      if(body){writes++;finish(row,(body as {fields:{customfield_14608:string}}).fields.customfield_14608);throw Error("offline");}
      return row;
    });
    const submit=()=>recordSeatReview(call,stage,"reviewer","approve","接口已核对","digest",{});
    await expect(submit()).rejects.toThrow("offline");await submit();expect(writes).toBe(1);
    await expect(recordSeatReview(call,stage,"reviewer","reject","重新修改","digest",{})).rejects.toThrow("不一致");
  });
  it("accepts an existing matching signed result without writing and rejects a different signer",async()=>{
    const row=draft();finish(row,"通过");
    const call=vi.fn(async(path:string,body?:object)=>{expect(body).toBeUndefined();return path==="/myself"?{name:"reviewer"}:row;});
    await recordSeatReview(call,stage,"reviewer","approve","核验原评审","digest",{});
    row.changelog.histories[0].author.name="other";
    await expect(recordSeatReview(call,stage,"reviewer","approve","核验原评审","digest",{})).rejects.toThrow();
    await expect(recordSeatReview(call,stage,"another","approve","核验原评审","digest",{})).rejects.toThrow("账号");
  });
});

describe("in-session delivery review", () => {
  const qa: DeliveryStageRecord = {...stage, stage:"test-cases", jiraKey:"PROJ-3"};
  const sha = "a".repeat(64);
  const request = {requestCommentId:"111",artifactName:"test-cases.json",artifactSha256:sha};
  const version = "test-cases.json SHA-256 " + sha;
  const signed = (id:string, account="reviewer", body="P4 评审通过。材料已核对\n"+version) =>
    ({id,author:{name:account},body,created:"2026-12-03T10:00:01Z"});
  function jira() {
    const comments = [signed("111","reviewer","P4 待评审\n"+version)];
    let dropReply = false;
    const call = vi.fn(async (path:string, body?:object) => {
      if (path==="/myself") return {name:"reviewer"};
      if (path.endsWith("fields=parent,issuetype"))
        return {key:qa.jiraKey,fields:{parent:{key:qa.parentKey},issuetype:{name:"详细测试用例编写"}}};
      if (path.includes("maxResults")) {
        const startAt = Number(new URL(path, "https://jira.example").searchParams.get("startAt"));
        return {startAt, total:comments.length, comments:comments.slice(startAt, startAt + 100)};
      }
      if (body) {
        const row = signed("113","reviewer",(body as {body:string}).body);
        comments.push(row);
        if(dropReply)throw Error("lost response");
        return row;
      }
      return comments.find(c=>path.endsWith("/"+c.id));
    });
    return {comments, call, loseWriteResponse:()=>{dropReply=true;}};
  }
  it("delivers provenance for the signed question only and leaves the stored reference intact", () => {
    const reference = "https://jira.example/browse/PROJ-3?focusedCommentId=113";
    const question = {text:`[Paperclip 审签 PROJ-3 111 test-cases.json ${sha}]`,digest:"digest",answer:reference,by:"owner",at:"time"};
    const record: DeliveryStageRecord = {...qa,ownerUserId:"owner",question,
      formalReviewHistory:[{digest:"digest",decision:"approve",by:"owner",at:"time",note:"用例已核对",reference}]};
    const reply = deliveryQuestionReply(record);
    expect(reply).toContain("结论评论 ID：113");
    expect(reply).toContain(version);
    expect(reply).toContain("本节点指定席位负责人");
    expect(record.question?.answer).toBe(reference);
    expect(deliveryQuestionReply({...record,question:{...question,digest:"new"}})).toBe(reference);
    expect(deliveryQuestionReply({...record,question:{...question,by:"other"}})).toBe(reference);
  });
  it("recovers a lost comment response without writing another and keeps the verified version", async () => {
    const j=jira();j.loseWriteResponse();
    const submit=()=>recordFormalDeliveryComment(j.call,qa,"reviewer",request,"digest",{decision:"approve",note:"用例已核对"});
    await expect(submit()).rejects.toThrow("lost response");
    await expect(submit()).resolves.toMatchObject({commentId:"113",decision:"approve",note:"用例已核对"});
    expect(j.call.mock.calls.filter(([,body])=>body)).toHaveLength(1);
  });
  it("imports the authorized Jira conclusion and ignores other authors", async ()=>{
    const j=jira();j.comments.push(signed("112","other"),signed("113"));
    await expect(recordFormalDeliveryComment(j.call,qa,"reviewer",request,"digest",{importExisting:true}))
      .resolves.toMatchObject({commentId:"113",decision:"approve"});
    expect(j.call.mock.calls.some(([,body])=>body)).toBe(false);
  });
  it.each(["other digest 111", "design-review other 111", "design-review digest 112"])(
    "ignores a verdict marked for another task, digest or invitation (%s)", async marker => {
      const j = jira();
      j.comments.push(signed("112", "reviewer", `评审通过\n${version}\n[Paperclip ${marker}]`));
      const sync = () => recordFormalDeliveryComment(j.call, qa, "reviewer", request, "digest", {importExisting:true});
      await expect(sync()).rejects.toThrow("尚无");
      j.comments.push(signed("114", "reviewer", `评审退回\n${version}\n[Paperclip design-review digest 111]`));
      await expect(sync()).resolves.toMatchObject({commentId:"114", decision:"reject"});
    },
  );
  it("rejects a copied marker before posting a second marker", async () => {
    const j = jira();
    await expect(recordFormalDeliveryComment(j.call, qa, "reviewer", request, "digest",
      { decision: "approve", note: "引用 [Paperclip other digest 112]" })).rejects.toThrow("审签标记");
    expect(j.call.mock.calls.some(([,body]) => body)).toBe(false);
  });
  it("recovers the 1001st comment after a lost write response", async () => {
    const j = jira();
    for (let i = 0; i < 999; i++) j.comments.push(signed(String(200 + i), "other"));
    j.loseWriteResponse();
    const submit = () => recordFormalDeliveryComment(j.call, qa, "reviewer", request, "digest", {decision:"approve", note:"通过"});
    await expect(submit()).rejects.toThrow("lost response");
    await expect(submit()).resolves.toMatchObject({commentId:"113", decision:"approve"});
    expect(j.call.mock.calls.filter(([,body]) => body)).toHaveLength(1);
  });
  it("does not confuse an invitation or different digest with a formal verdict", async ()=>{
    const j=jira();j.comments.push(signed("112","reviewer","评审通过\ntest-cases.json SHA-256 "+"b".repeat(64)));
    await expect(recordFormalDeliveryComment(j.call,qa,"reviewer",request,"digest",{importExisting:true}))
      .rejects.toThrow("尚无");
  });
});
