import {randomUUID} from 'node:crypto';
import {approvedMatchUser} from './match-pairing.mjs';
import {buildEventsHtml} from './events.mjs';
import {createMatchReceiptLease} from './match-receipts.mjs';
import {DEAD,DELAY_MINUTES,FINISHED} from './config.mjs';

// Manual deliveries intentionally never update automatic status, attempts, sentAt or dispatch fences.
export async function regenerateAssignedMatches({prisma,userId,backgroundPath,fixtureId,scope,tg,renderPost,brandLookFields,cleanupMatchArtifacts=async()=>{},cleanupMatchHtml=async()=>{},receiptLeaseFactory=createMatchReceiptLease,isActive=()=>true}) {
  const selections=await prisma.selection.findMany({where:{userId,backgroundPath,status:{not:'DESELECTED'},...(fixtureId==='all'?{}:{fixtureId})},include:{match:true}});
  const result={sent:0,unavailable:0,failed:0};
  let receiptLease=null;
  if(selections.length){
    try{receiptLease=await receiptLeaseFactory(prisma);}
    catch{return {...result,failed:selections.length};} // Fail closed if receipt-aware cleanup is installed but its lease cannot be acquired.
  }
  try{for(const sel of selections){
    if(!isActive()||!await approvedMatchUser(prisma,userId,scope))break;
    let releaseLease=null;
    try{
      if(receiptLease){
        releaseLease=await receiptLease.acquire(sel.fixtureId);
        if(!releaseLease){result.failed++;continue;}
      }
      const current=receiptLease?await prisma.selection.findFirst({where:{id:sel.id,userId},include:{match:true}}):sel;
      if(!current||current.status==='DESELECTED'||!current.match){result.unavailable++;continue;}
      const match=current.match;
      if(!Number.isInteger(match.homeScore)||!Number.isInteger(match.awayScore)||match.homeScore<0||match.awayScore<0){result.unavailable++;continue;}
      if(!isActive()||!await approvedMatchUser(prisma,userId,scope))break;
      const brand=await prisma.brand.findFirst({where:{userId},orderBy:{createdAt:'desc'}});
      let custom={};
      if(brand?.templateRef?.startsWith('custom:')){
        const template=await prisma.template.findFirst({where:{id:brand.templateRef.slice(7),userId},select:{html:true}});
        custom=template?{template:'classic',template_html:template.html}:{template:'classic'};
      }
      const jpg=await renderPost({fixture_id:`manual_${match.fixtureId}_${randomUUID()}`,
        ...await brandLookFields(brand),...custom,background_path:backgroundPath,
        league_id:match.leagueId,league_logo:match.leagueLogo,home_team_id:match.homeTeamId,away_team_id:match.awayTeamId,home_logo:match.homeLogo,away_logo:match.awayLogo,
        home_team:match.homeTeam,away_team:match.awayTeam,home_score:match.homeScore,away_score:match.awayScore,
        ...buildEventsHtml(match.eventsJson??[],{home_team_id:match.homeTeamId,away_team_id:match.awayTeamId,home_team:match.homeTeam,away_team:match.awayTeam,home_score:match.homeScore,away_score:match.awayScore})});
      await cleanupMatchHtml(jpg).catch(()=>{});
      if(!isActive()||!await approvedMatchUser(prisma,userId,scope))break;
      await receiptLease?.assertHeld?.(sel.fixtureId);
      await tg.sendDocument(scope.identity.chatId,jpg,`Manual regeneration — ${match.homeTeam} ${match.homeScore}-${match.awayScore} ${match.awayTeam}`,undefined,{beforeDispatch:async()=>{
        if(!isActive()||!await approvedMatchUser(prisma,userId,scope))throw Object.assign(Error('Access revoked'),{deliveryNotAttempted:true});
        await receiptLease?.assertHeld?.(sel.fixtureId);
      }});
      // Cleanup is requested only after Telegram confirms the document was accepted.
      await cleanupMatchArtifacts(jpg).catch(()=>{});
      result.sent++;
    }catch{result.failed++;} // No automatic Telegram resend when delivery is ambiguous.
    finally{await releaseLease?.();}
  }
  }finally{await receiptLease?.close();}
  return result;
}

const LIVE_STATUS_MAX_AGE_MS=3*60_000;

// An on-demand live result uses the worker's latest persisted score/clock and a
// fresh events response. It never changes the automatic live/final delivery state.
export function isCurrentLivePhotoAvailable(match,now=Date.now()){
  const kickoff=new Date(match?.kickoff).getTime(),checked=new Date(match?.lastCheckedAt).getTime();
  return Number.isFinite(kickoff)&&kickoff+DELAY_MINUTES*60_000<=now&&
    Number.isFinite(checked)&&checked<=now&&now-checked<=LIVE_STATUS_MAX_AGE_MS&&
    ['2H','ET'].includes(match?.statusShort)&&Number.isInteger(match?.elapsedMinutes)&&match.elapsedMinutes>=0&&
    Number.isInteger(match?.homeScore)&&match.homeScore>=0&&Number.isInteger(match?.awayScore)&&match.awayScore>=0;
}

const IN_PLAY=new Set(['1H','HT','2H','ET','BT','P','LIVE','INT','SUSP']);

// Kicked off, but the worker has not started checking it yet, so nothing stored is current.
export function isBeforeFirstCheck(match,now=Date.now()){
  const kickoff=new Date(match?.kickoff).getTime();
  return Number.isFinite(kickoff)&&kickoff<=now&&now<kickoff+DELAY_MINUTES*60_000&&!DEAD.has(match?.statusShort);
}

export async function sendRequestedLiveMatch({prisma,userId,fixtureId,scope,tg,renderPost,brandLookFields,fetchEvents,fetchFixture,downloadBackground,fileExists,defaultBackground,requireAssignedBackground=false,cleanupMatchArtifacts=async()=>{},cleanupMatchHtml=async()=>{},isActive=()=>true,now=Date.now}){
  const selection=await prisma.selection.findFirst({where:{userId,fixtureId,status:'SELECTED'},include:{match:true}});
  if(!selection?.match)return {reason:'not-selected'};
  let match=selection.match;
  const t=now(),early=requireAssignedBackground&&isBeforeFirstCheck(match,t);
  if(!early&&!isCurrentLivePhotoAvailable(match,t))return {reason:'not-ready'};
  const approved=await approvedMatchUser(prisma,userId,scope);
  if(!isActive()||!approved)return {reason:'revoked'};

  let background;
  if(requireAssignedBackground){
    if(!selection.backgroundPath||!await fileExists(selection.backgroundPath))return {reason:'no-background'};
    background={background_path:selection.backgroundPath};
  }
  let rawEvents;
  if(early){
    // The result is used for this photo only; the automatic worker state stays untouched.
    const fixture=await fetchFixture(fixtureId),status=fixture?.fixture?.status,goals=fixture?.goals;
    if(!(IN_PLAY.has(status?.short)||FINISHED.has(status?.short))||!Number.isInteger(status.elapsed)||
      !Number.isInteger(goals?.home)||!Number.isInteger(goals?.away))return {reason:'not-live'};
    match={...match,homeScore:goals.home,awayScore:goals.away,elapsedMinutes:status.elapsed,extraMinutes:status.extra};
    rawEvents=Array.isArray(fixture.events)?fixture.events:await fetchEvents(fixtureId);
  }else rawEvents=await fetchEvents(fixtureId);
  const elapsed=match.elapsedMinutes,extra=Number.isInteger(match.extraMinutes)&&match.extraMinutes>0?match.extraMinutes:0;
  const events=(Array.isArray(rawEvents)?rawEvents:[]).filter(ev=>{
    if(early)return true;
    const minute=ev?.time?.elapsed,added=Number.isInteger(ev?.time?.extra)&&ev.time.extra>0?ev.time.extra:0;
    return Number.isInteger(minute)&&(minute<elapsed||(minute===elapsed&&added<=extra));
  });
  const brand=await prisma.brand.findFirst({where:{userId},orderBy:{createdAt:'desc'}});
  let custom={};
  if(brand?.templateRef?.startsWith('custom:')){
    const template=await prisma.template.findFirst({where:{id:brand.templateRef.slice(7),userId},select:{html:true}});
    custom=template?{template:'classic',template_html:template.html}:{template:'classic'};
  }
  if(!background){
    if(selection.backgroundPath&&await fileExists(selection.backgroundPath))background={background_path:selection.backgroundPath};
    else if(brand?.backgroundPath&&await fileExists(brand.backgroundPath))background={background_path:brand.backgroundPath};
    else if(brand?.backgroundUrl){
      try{const path=await downloadBackground(brand.id,brand.backgroundUrl);if(path)background={background_path:path};}catch{}
    }
  }
  background??={background_data_uri:defaultBackground};
  const payload={fixture_id:`manual_live_${fixtureId}_${randomUUID()}`,...await brandLookFields(brand),...custom,...background,
    league_id:match.leagueId,league_logo:match.leagueLogo,home_team_id:match.homeTeamId,away_team_id:match.awayTeamId,
    home_logo:match.homeLogo,away_logo:match.awayLogo,home_team:match.homeTeam,away_team:match.awayTeam,
    home_score:match.homeScore,away_score:match.awayScore,
    ...buildEventsHtml(events,{home_team_id:match.homeTeamId,away_team_id:match.awayTeamId,home_team:match.homeTeam,away_team:match.awayTeam,home_score:match.homeScore,away_score:match.awayScore})};
  const image=await renderPost(payload,{userId,owner:approved.accessVersion===undefined});
  await cleanupMatchHtml(image).catch(()=>{});
  if(!isActive()||!await approvedMatchUser(prisma,userId,scope))return {reason:'revoked'};
  const minute=String(elapsed)+(extra?`+${extra}`:'');
  await tg.sendDocument(scope.identity.chatId,image,`Current Result (${minute}') — ${match.homeTeam} ${match.homeScore}-${match.awayScore} ${match.awayTeam}`,undefined,{beforeDispatch:async()=>{
    if(!isActive()||!await approvedMatchUser(prisma,userId,scope))throw Object.assign(Error('Match access revoked'),{deliveryNotAttempted:true});
  }});
  await cleanupMatchArtifacts(image).catch(()=>{});
  return {sent:true,elapsed,extra};
}
