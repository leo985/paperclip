import {afterEach,describe,expect,it,vi} from 'vitest';
import type {agents,Db} from '@paperclipai/db';
vi.mock('./secrets.js',()=>({secretService:()=>({resolveSecretValue:async()=> 'private-test-token'})}));
vi.mock('./harness-execution-routing.js',()=>({resolveHarnessRoute:(s:any)=>({capability:{roles:s.testRoles??['coding']}})}));
import {leastLoadedSeat,chooseDeliverySeat,deliverySeatMatchesAssignee,deliverySeatCandidates,readDeliveryJiraAssignments} from './delivery-seat-assignment.js';
type Seat=typeof agents.$inferSelect;
const assignment={account:'user123',displayName:'张三',origin:'http://jira.fingard.com:6001'};
const seat=(id='seat',extra:any={}):Seat=>({id,status:'idle',adapterConfig:{dsp7Transport:'outbound',dsp7Seat:{ownerUserId:'owner'},dsp7JiraDispatch:{projectId:'project',jiraBaseUrl:assignment.origin,jiraAssignee:'user123',enabled:true}},...extra}) as Seat;
afterEach(()=>vi.unstubAllGlobals());
describe('delivery Jira assignee seat binding',()=>{
 it('uses exact account, project and origin, never the display name or seat availability',()=>{
  expect(deliverySeatMatchesAssignee(seat(),'project',assignment)).toBe(true);
  expect(deliverySeatMatchesAssignee(seat(),'other',assignment)).toBe(false);
  for(const account of ['', '张三','User123'])expect(deliverySeatMatchesAssignee(seat(),'project',{...assignment,account})).toBe(false);
  expect(deliverySeatMatchesAssignee(seat(),'project',{...assignment,origin:'https://other.example'})).toBe(false);
  const busy=seat();busy.adapterConfig.dsp7SeatPresence={state:'busy'};expect(deliverySeatMatchesAssignee(busy,'project',assignment)).toBe(true);
  expect(deliverySeatMatchesAssignee(seat('s',{status:'paused'}),'project',assignment)).toBe(false);
 });
 it('only overrides the Jira login for authorized project seats and retains capability checks',()=>{
   const a=seat('a'), b=seat('b');
   const source={...assignment,account:'other'};
   const group=['a'];
   expect(deliverySeatCandidates([a,b],'project',source,'development','coding',group)).toEqual([a]);
   expect(deliverySeatCandidates([a,b],'project',source,'development','code-review',group)).toEqual([]);
   expect(deliverySeatMatchesAssignee(a,'other',source,group)).toBe(false);
   expect(deliverySeatMatchesAssignee(a,'project',{...source,origin:'https://wrong.example'},group)).toBe(false);
   expect(deliverySeatMatchesAssignee(b,'project',assignment,group)).toBe(false);
   expect(leastLoadedSeat([a,b],new Map([['a',1]]))).toBe(b);
   a.adapterConfig.dsp7SeatPresence={state:'busy',lastSeenAt:new Date().toISOString(),activeRuns:[{}]};
   expect(leastLoadedSeat([a,b],new Map())).toBe(a);
 });
 it('excludes online seats with a model error from automatic and manual assignment',()=>{
   const item=seat('unconfigured');
   item.adapterConfig.dsp7SeatPresence={state:'idle',lastSeenAt:new Date().toISOString(),modelError:'模型未配置'};
   expect(leastLoadedSeat([item],new Map())).toBeUndefined();
   expect(deliverySeatCandidates([item],'project',assignment,'development','coding')).toEqual([]);
 });
 it('skips broken seats, prefers free slots and keeps queueing for offline seats',()=>{
   const candidate=(state:string,limit=1)=>{
     const item=seat(state,{runtimeConfig:{heartbeat:{maxConcurrentRuns:limit}}});
     item.adapterConfig.dsp7SeatPresence={state,lastSeenAt:new Date().toISOString(),acceptingWork:true,
       capabilities:['seat-concurrency-v1'],activeRuns:state==='busy'?[{}]:[]};
     return item;
   };
   const idle=candidate('idle'), full=candidate('busy'), free=candidate('busy',2);
   const broken=[candidate('config_error'),candidate('error')];
   expect(leastLoadedSeat([...broken,idle],new Map())).toBe(idle);
   expect(leastLoadedSeat(broken,new Map())).toBeUndefined();
   expect(leastLoadedSeat([full,free],new Map())).toBe(free);
   expect(leastLoadedSeat([seat(),full],new Map())).toBe(full);
 });
 it('autobinds only a unique candidate, validates explicit choices and never chooses another person',()=>{
  const a=seat('a'),b=seat('b');expect(chooseDeliverySeat([a],undefined,'DEV-1')).toBe('a');
  expect(()=>chooseDeliverySeat([],undefined,'DEV-1')).toThrow('未配置');
  expect(()=>chooseDeliverySeat([a,b],undefined,'DEV-1')).toThrow('多个');
  expect(chooseDeliverySeat([a,b],'b','DEV-1')).toBe('b');
  expect(()=>chooseDeliverySeat([a],'b','DEV-1')).toThrow('不属于');
  expect(deliverySeatCandidates([a,seat('x',{testRoles:['functional-test']})],'project',assignment,'development','coding').map(s=>s.id)).toEqual(['a']);
 });
 it('reads complete current identities with the company project connection without returning credentials',async()=>{
  const db={select:()=>({from:()=>({where:async()=>[{jiraBaseUrl:assignment.origin,jiraSecretId:'secret'}]})})} as unknown as Db;
  const fetcher=vi.fn(async(_url:unknown)=>Response.json({key:'DEV-1',fields:{assignee:{name:'user123',displayName:'张三'}}}));vi.stubGlobal('fetch',fetcher);
  const result=await readDeliveryJiraAssignments(db,'company','project',['DEV-1']);expect(result.get('DEV-1')).toEqual(assignment);
  const url=new URL(String(fetcher.mock.calls[0]?.[0]));expect(url.pathname).toBe('/rest/api/2/issue/DEV-1');expect(url.searchParams.get('fields')).toBe('assignee');
 });
 it('requires a complete batch for multi-issue planning', async()=>{
  const db={select:()=>({from:()=>({where:async()=>[{jiraBaseUrl:assignment.origin,jiraSecretId:'secret'}]})})} as unknown as Db;
  const issues=['DEV-2','DEV-1'].map(key=>({key,fields:{assignee:{accountId:'user123'}}}));
  const fetcher=vi.fn(async(_url:URL)=>Response.json({startAt:0,total:2,issues}));vi.stubGlobal('fetch',fetcher);
  const keys=['DEV-1','DEV-2'];
  expect((await readDeliveryJiraAssignments(db,'company','project',keys)).size).toBe(2);
  expect(fetcher.mock.calls[0][0].pathname).toBe('/rest/api/2/search');
  issues[0]=issues[1];
  await expect(readDeliveryJiraAssignments(db,'company','project',keys)).rejects.toMatchObject({status:503});
 });
 it('distinguishes unavailable Jira checks from denied access', async()=>{
  const db={select:()=>({from:()=>({where:async()=>[{jiraBaseUrl:assignment.origin,jiraSecretId:'secret'}]})})} as unknown as Db;
  for (const [status, expected] of [[429,503],[502,503],[403,409]]) {
   vi.stubGlobal('fetch',async()=>new Response(null,{status}));
   await expect(readDeliveryJiraAssignments(db,'company','project',['DEV-1'])).rejects.toMatchObject({status:expected});
  }
 });
 it('fails closed on incomplete or unrelated Jira records and retains unassigned identity as unmatched',async()=>{
  const db={select:()=>({from:()=>({where:async()=>[{jiraBaseUrl:assignment.origin,jiraSecretId:'secret'}]})})} as unknown as Db;
  for(const page of [{}, {key:'OTHER-1',fields:{assignee:null}}, {key:'DEV-1',fields:{}}, {key:'DEV-1',fields:{assignee:{displayName:'张三'}}}]){
   vi.stubGlobal('fetch',async()=>Response.json(page));await expect(readDeliveryJiraAssignments(db,'company','project',['DEV-1'])).rejects.toMatchObject({status:503});
  }
  vi.stubGlobal('fetch',async()=>Response.json({key:'DEV-1',fields:{assignee:null}}));
  const result=await readDeliveryJiraAssignments(db,'company','project',['DEV-1']);expect(deliverySeatMatchesAssignee(seat(),'project',result.get('DEV-1')!)).toBe(false);
 });
});

it('keeps an offline assignee seat selectable using its registered capabilities',()=>{
 const offline=seat();
 offline.adapterConfig.dsp7SeatPresence={lastSeenAt:new Date(0).toISOString(),state:'offline',acceptingWork:false};
 const candidates=deliverySeatCandidates([offline],'project',assignment,'development','coding');
 expect(candidates.map(s=>s.id)).toEqual([offline.id]);
 expect(chooseDeliverySeat(candidates,undefined,'DEV-1')).toBe(offline.id);
});

it('requires a matching Jira assignee for the existing requirements review', () => {
 const reviewer = seat('reviewer', {testRoles: ['requirements-review']});
 const candidates = (account: string) => deliverySeatCandidates([reviewer],'project',{...assignment,account},'analysis','requirements-review');
 expect(candidates('original-developer')).toEqual([]);
 expect(candidates('user123')).toEqual([reviewer]);
});
