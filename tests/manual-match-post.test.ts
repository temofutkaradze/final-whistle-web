import {describe,it,expect,vi} from 'vitest';
import {createFakeDb} from './helpers/fake-prisma';
import {isCurrentLivePhotoAvailable,regenerateAssignedMatches,sendRequestedLiveMatch} from '../scripts/lib/manual-match-post.mjs';
function setup(){
 const db=createFakeDb({now:100});
 db.tables.user.push({id:'u1',botToken:'test',botId:'1'});
 db.tables.matchTelegramBinding.push({userId:'u1',botId:'1',telegramUserId:'101',chatId:'101'});
 db.tables.brand.push({id:'b',userId:'u1',name:'Page',templateRef:'classic'});
 db.tables.match.push({fixtureId:1,statusShort:'FT',homeTeamId:26,awayTeamId:1,homeTeam:'A',awayTeam:'B',homeScore:2,awayScore:1,eventsJson:[]});
 db.tables.selection.push({id:'s',fixtureId:1,userId:'u1',status:'COMPLETED',backgroundPath:'new.jpg',sentAt:new Date(1),liveStatus:'SENT',finalDispatchAt:new Date(1)});
 const tg={sendDocument:vi.fn(async()=>{})},renderPost=vi.fn(async(_payload:any)=>'/test.jpg'),cleanupMatchArtifacts=vi.fn(async()=>({deleted:0})),cleanupMatchHtml=vi.fn(async()=>({deleted:0}));
 const run=(extra:any={})=>regenerateAssignedMatches({prisma:db.prisma,userId:'u1',backgroundPath:'new.jpg',fixtureId:1,scope:{botId:'1',connectionToken:'test',identity:{chatId:'101',telegramUserId:'101'}},tg,renderPost,cleanupMatchArtifacts,cleanupMatchHtml,brandLookFields:async()=>({page_name:'Page',template:'classic'}),...extra});
 return {db,tg,renderPost,cleanupMatchArtifacts,cleanupMatchHtml,run};
}
describe('manual background regeneration',()=>{
 it('does not dispatch after its manual lease is lost during rendering and always closes the lease',async()=>{
  const f=setup(),release=vi.fn(async()=>{}),lease={acquire:vi.fn(async()=>release),assertHeld:vi.fn(async()=>{throw Object.assign(Error('lost lease'),{deliveryNotAttempted:true});}),close:vi.fn(async()=>{})};
  expect(await f.run({receiptLeaseFactory:async()=>lease})).toMatchObject({sent:0,failed:1});
  expect(f.tg.sendDocument).not.toHaveBeenCalled();expect(f.cleanupMatchArtifacts).not.toHaveBeenCalled();expect(release).toHaveBeenCalledOnce();expect(lease.close).toHaveBeenCalledOnce();
 });
 it('closes the manual lease even if the initial authorization lookup fails',async()=>{
  const f=setup(),lease={acquire:vi.fn(),close:vi.fn(async()=>{})};
  f.db.prisma.user.findUnique=vi.fn(async()=>{throw Error('database offline');});
  await expect(f.run({receiptLeaseFactory:async()=>lease})).rejects.toThrow('database offline');expect(lease.close).toHaveBeenCalledOnce();
 });
 it('repeatedly renders and sends a completed match as a document without altering automatic receipts',async()=>{
  const f=setup(),before=structuredClone(f.db.tables.selection);
  expect(await f.run()).toMatchObject({sent:1});expect(await f.run()).toMatchObject({sent:1});
  expect(f.tg.sendDocument).toHaveBeenCalledTimes(2);expect(f.renderPost.mock.calls[0][0]).toMatchObject({background_path:'new.jpg',home_team_id:26,away_team_id:1,home_score:2,away_score:1,page_name:'Page'});
  expect(f.cleanupMatchArtifacts).toHaveBeenCalledTimes(2);
  expect(f.cleanupMatchHtml).toHaveBeenCalledTimes(2);
  expect(f.renderPost.mock.calls[0][0].fixture_id).not.toBe(f.renderPost.mock.calls[1][0].fixture_id);
  expect(f.db.tables.selection).toEqual(before);
 });
 it('does not invent a score or send after authorization is revoked during rendering',async()=>{
  const f=setup();f.db.tables.match[0].homeScore=null;expect(await f.run()).toMatchObject({unavailable:1});expect(f.renderPost).not.toHaveBeenCalled();
  f.db.tables.match[0].homeScore=2;f.renderPost.mockImplementationOnce(async()=>{f.db.tables.matchTelegramBinding.length=0;return '/test.jpg';});
  await f.run();expect(f.tg.sendDocument).not.toHaveBeenCalled();
 });
 it('does not automatically retry an ambiguous Telegram send or modify final status',async()=>{
  const f=setup();f.tg.sendDocument.mockRejectedValueOnce(new Error('timeout'));
  expect(await f.run()).toMatchObject({failed:1});expect(f.tg.sendDocument).toHaveBeenCalledTimes(1);expect(f.cleanupMatchArtifacts).not.toHaveBeenCalled();expect(f.cleanupMatchHtml).toHaveBeenCalledTimes(1);expect(f.db.tables.selection[0].status).toBe('COMPLETED');
 });
 it('holds a receipt lease around manual render and send, then releases it',async()=>{
  const f=setup(),release=vi.fn(async()=>{}),lease={acquire:vi.fn(async()=>release),close:vi.fn(async()=>{})};
  expect(await f.run({receiptLeaseFactory:vi.fn(async()=>lease)})).toMatchObject({sent:1});
  expect(lease.acquire).toHaveBeenCalledWith(1);expect(release).toHaveBeenCalledOnce();expect(lease.close).toHaveBeenCalledOnce();
 });
 it('does not generate a manual image while receipt cleanup owns the Match lease',async()=>{
  const f=setup(),lease={acquire:vi.fn(async()=>null),close:vi.fn(async()=>{})};
  expect(await f.run({receiptLeaseFactory:vi.fn(async()=>lease)})).toMatchObject({sent:0,failed:1});
  expect(f.renderPost).not.toHaveBeenCalled();expect(f.tg.sendDocument).not.toHaveBeenCalled();expect(lease.close).toHaveBeenCalledOnce();
 });
});

describe('on-demand current live match photo',()=>{
 it('is available after 107 minutes from kickoff only with a fresh live score',()=>{
  const now=Date.now(),match={kickoff:new Date(now-108*60_000),statusShort:'2H',elapsedMinutes:88,homeScore:2,awayScore:1,lastCheckedAt:new Date(now-60_000)};
  expect(isCurrentLivePhotoAvailable(match,now)).toBe(true);
  expect(isCurrentLivePhotoAvailable({...match,kickoff:new Date(now-106*60_000)},now)).toBe(false);
  expect(isCurrentLivePhotoAvailable({...match,statusShort:'FT'},now)).toBe(false);
  expect(isCurrentLivePhotoAvailable({...match,lastCheckedAt:new Date(now-4*60_000)},now)).toBe(false);
 });

 it('fetches current events per request, renders the stored score and leaves automatic delivery state unchanged',async()=>{
  const f=setup(),now=Date.now(),match=f.db.tables.match[0],selection=f.db.tables.selection[0];
  Object.assign(match,{kickoff:new Date(now-108*60_000),statusShort:'2H',elapsedMinutes:88,extraMinutes:null,lastCheckedAt:new Date(now-30_000),homeScore:2,awayScore:1});
  selection.status='SELECTED';selection.backgroundPath='current-bg.png';
  const before=structuredClone(selection),fetchEvents=vi.fn(async()=>[
    {type:'Goal',detail:'Normal Goal',comments:null,time:{elapsed:80,extra:null},player:{id:7,name:'Dani Olmo Carvajal'},team:{id:26,name:'A'}},
    {type:'Goal',detail:'Normal Goal',comments:null,time:{elapsed:89,extra:null},player:{id:8,name:'Future Scorer'},team:{id:26,name:'A'}},
  ]);
  const args={prisma:f.db.prisma,userId:'u1',fixtureId:1,
    scope:{botId:'1',connectionToken:'test',memberVersion:undefined,identity:{chatId:'101',telegramUserId:'101'}},
    tg:f.tg,renderPost:f.renderPost,brandLookFields:async()=>({page_name:'Page',template:'classic'}),fetchEvents,
    downloadBackground:vi.fn(),fileExists:async()=>true,defaultBackground:'data:image/png;base64,AA==',
    cleanupMatchArtifacts:f.cleanupMatchArtifacts,cleanupMatchHtml:f.cleanupMatchHtml,now:()=>now};
  expect(await sendRequestedLiveMatch(args)).toMatchObject({sent:true,elapsed:88});
  expect(await sendRequestedLiveMatch(args)).toMatchObject({sent:true,elapsed:88});
  expect(fetchEvents).toHaveBeenCalledTimes(2);
  expect(f.renderPost.mock.calls[0][0]).toMatchObject({background_path:'current-bg.png',home_score:2,away_score:1});
  expect(f.renderPost.mock.calls[0][0].home_events_html).toContain('D. Olmo');
  expect(f.renderPost.mock.calls[0][0].home_events_html).not.toContain('Future Scorer');
  expect(f.tg.sendDocument).toHaveBeenCalledTimes(2);
  expect(f.db.tables.selection[0]).toEqual(before);
 });

 it('does not request events unless the match is selected and eligible',async()=>{
  const f=setup(),now=Date.now(),fetchEvents=vi.fn();f.db.tables.selection[0].status='SELECTED';Object.assign(f.db.tables.match[0],{kickoff:new Date(now-108*60_000),statusShort:'2H',elapsedMinutes:88,homeScore:2,awayScore:1,lastCheckedAt:new Date(now)});
  const args={prisma:f.db.prisma,userId:'u1',fixtureId:1,scope:{botId:'1',connectionToken:'test',identity:{chatId:'101',telegramUserId:'101'}},tg:f.tg,renderPost:f.renderPost,brandLookFields:async()=>({}),fetchEvents,downloadBackground:vi.fn(),fileExists:async()=>false,defaultBackground:'data:image/png;base64,AA=='};
  expect(await sendRequestedLiveMatch({...args,fixtureId:2})).toMatchObject({reason:'not-selected'});
  f.db.tables.match[0].kickoff=new Date(now-106*60_000);
  expect(await sendRequestedLiveMatch(args)).toMatchObject({reason:'not-ready'});
  expect(fetchEvents).not.toHaveBeenCalled();expect(f.renderPost).not.toHaveBeenCalled();
 });

 it('requires the previously assigned photo for the get photo request flow',async()=>{
  const f=setup(),now=Date.now(),fetchEvents=vi.fn();f.db.tables.selection[0].status='SELECTED';f.db.tables.selection[0].backgroundPath=null;
  Object.assign(f.db.tables.match[0],{kickoff:new Date(now-108*60_000),statusShort:'2H',elapsedMinutes:88,homeScore:2,awayScore:1,lastCheckedAt:new Date(now)});
  const result=await sendRequestedLiveMatch({prisma:f.db.prisma,userId:'u1',fixtureId:1,scope:{botId:'1',connectionToken:'test',identity:{chatId:'101',telegramUserId:'101'}},
    tg:f.tg,renderPost:f.renderPost,brandLookFields:async()=>({}),fetchEvents,downloadBackground:vi.fn(),fileExists:async()=>false,
    defaultBackground:'data:image/png;base64,AA==',requireAssignedBackground:true});
  expect(result).toEqual({reason:'no-background'});expect(fetchEvents).not.toHaveBeenCalled();expect(f.renderPost).not.toHaveBeenCalled();
 });
 it('get photo before 107 minutes uses one fixture request and saves nothing',async()=>{
  const f=setup(),now=Date.now(),selection=f.db.tables.selection[0];selection.status='SELECTED';
  Object.assign(f.db.tables.match[0],{kickoff:new Date(now-30*60_000),statusShort:'NS',homeScore:null,awayScore:null});
  const before=structuredClone(f.db.tables.match[0]),fetchEvents=vi.fn();
  const fetchFixture=vi.fn(async()=>({fixture:{status:{short:'1H',elapsed:30,extra:null}},goals:{home:1,away:0},
    events:[{type:'Goal',detail:'Normal Goal',comments:null,time:{elapsed:12,extra:null},player:{id:7,name:'Dani Olmo Carvajal'},team:{id:26,name:'A'}}]}));
  const args={prisma:f.db.prisma,userId:'u1',fixtureId:1,scope:{botId:'1',connectionToken:'test',identity:{chatId:'101',telegramUserId:'101'}},
    tg:f.tg,renderPost:f.renderPost,brandLookFields:async()=>({}),fetchEvents,fetchFixture,downloadBackground:vi.fn(),fileExists:async()=>true,
    defaultBackground:'data:image/png;base64,AA==',requireAssignedBackground:true,now:()=>now};
  expect(await sendRequestedLiveMatch(args)).toMatchObject({sent:true,elapsed:30});
  expect(fetchFixture).toHaveBeenCalledOnce();expect(fetchEvents).not.toHaveBeenCalled();
  expect(f.renderPost.mock.calls[0][0]).toMatchObject({home_score:1,away_score:0});
  expect(f.renderPost.mock.calls[0][0].home_events_html).toContain('D. Olmo');
  expect(f.db.tables.match[0]).toEqual(before);
 });
});
