import {db,doc,getDoc,getDocs,setDoc,updateDoc,collection,query,where,serverTimestamp,runTransaction} from './firebase.js';
import {getHotFoodConfig,getHotFoodProducts,getInitialCookingPlan,addHotFoodAudit,isHotFoodWeekLocked} from './hot-food-store.js';
import {getUsers,getStaffAvailability,getTasksForDate,slotForClock,dayKey,getWeeklyTemplate,getShiftCoverRules,completeTask} from './store.js';

const pad=n=>String(n).padStart(2,'0');
const mins=s=>{const m=String(s||'').match(/^(\d{1,2}):(\d{2})/);return m?+m[1]*60 + +m[2]:null};
const hm=n=>`${pad(Math.floor(n/60)%24)}:${pad(n%60)}`;
const isoDate=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const deadlineAt=(date,time,duration)=>{
  const parts=String(date).split('-').map(Number);
  const value=new Date(parts[0],parts[1]-1,parts[2]);
  value.setMinutes(mins(time)+Number(duration));
  return value;
};
let backlogLastCheckedAt=0;
let backlogBusy=false;

const nowHM=()=>hm(new Date().getHours()*60+new Date().getMinutes());
const validTime=value=>/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value||''));
const dayLower=d=>dayKey(d).toLowerCase();
const parseShift=s=>String(s||'').split(',').map(x=>x.trim()).map(x=>{const m=x.match(/(\d{1,2}):?(\d{2})?\s*[-–]\s*(\d{1,2}):?(\d{2})?/);return m?{a:+m[1]*60+(+m[2]||0),b:+m[3]*60+(+m[4]||0)}:null}).filter(Boolean);
const activeStatus=x=>!['completed','cancelled','missed'].includes(x.status);
// Independent operational cutoff: every day at 23:00 local shop time.
// This ends data entry, NOT the 4-hour hot-holding safety limit.
export const HOT_FOOD_DAILY_CUTOFF='23:00';
const cutoffElapsed=(date,now=new Date())=>date<isoDate(now)||(date===isoDate(now)&&now.getHours()*60+now.getMinutes()>=mins(HOT_FOOD_DAILY_CUTOFF));
const requireEntryWindow=date=>{
  if(cutoffElapsed(date))throw new Error(`Hot Food for ${date} closed at ${HOT_FOOD_DAILY_CUTOFF}. Historical records are read-only; contact the manager for an audited correction.`);
};

export function hotFoodSchedule(date){
  const sun=new Date(date+'T12:00:00').getDay()===0;
  return {initial:sun?'07:00':'06:00',second:sun?'11:00':'10:00',firstCheck:sun?'07:55':'06:55'};
}
export async function isHotFoodEnabled(){return (await getHotFoodConfig()).enabled===true;}

async function chooseAssignee(date,time){
  const [users,av,tasks]=await Promise.all([getUsers(),getStaffAvailability(),getTasksForDate(date,{ensure:false})]);
  const people=users.filter(u=>u.active!==false&&(u.role==='staff'||u.role==='assignee'));
  const t=mins(time), week=av?.week||{};
  const available=people.filter(p=>parseShift(week?.[p.id]?.[dayLower(date)]||'').some(w=>t>=w.a&&t<w.b));
  const pool=available.length?available:people;
  const slot=slotForClock(time,date);
  const scored=pool.map(p=>({p,load:tasks.filter(x=>x.slotId===slot&&x.assignedTo===p.id&&x.status!=='cancelled').reduce((a,x)=>a+(Number(x.effortMinutes)||0),0)})).sort((a,b)=>a.load-b.load||String(a.p.id).localeCompare(String(b.p.id)));
  return scored[0]?.p||null;
}
// First distinct active morning starter, independent of workload and old weekday owners.
function firstMorningStarter(date,week,users){
 const day=dayLower(date),candidates=[];
 for(const person of users.filter(u=>u.active!==false&&(u.role==='staff'||u.role==='assignee')))
  for(const shift of parseShift(week?.[person.id]?.[day]||''))if(shift.a<720)candidates.push({person,start:shift.a});
 candidates.sort((a,b)=>a.start-b.start||String(a.person.id).localeCompare(String(b.person.id)));
 return candidates[0]?.person||null;
}
async function reconcileInitialCookingAssignment(date,person){
 if(date<isoDate(new Date())||!person?.id)return false;
 const ref=doc(db,'dailyTasks',`hf_${date}_initial`);
 return runTransaction(db,async tx=>{
  const snap=await tx.get(ref);if(!snap.exists())return false;
  const t=snap.data();
  if(t.hotFoodType!=='cooking_initial'||t.status!=='pending'||t.dayOnlyOverride||t.assignmentLocked||
     t.shiftCoverRuleId||t.shiftCoverScope||(t.originalAssignedTo&&t.originalAssignedTo!==t.assignedTo)||
     (t.assignmentSource==='manager_override'))return false;
  if(t.assignedTo===person.id&&t.assignedName===person.name)return false;
  tx.update(ref,{assignedTo:person.id,assignedName:person.name||'Unassigned',
   originalAssignedTo:person.id,originalAssignedName:person.name||'Unassigned',assignmentSource:'morning_rota',updatedAt:serverTimestamp()});
  return true;
 });
}
export async function syncPendingInitialCookingWithAvailability(week){
 const cfg=await getHotFoodConfig();if(!cfg.enabled)return {changed:0,skipped:0};
 const [users,rows]=await Promise.all([getUsers(),getDocs(query(collection(db,'dailyTasks'),where('date','>=',isoDate(new Date())),where('date','<=',isoDate(new Date(Date.now()+90*86400000)))))]);
 let changed=0,skipped=0;
 for(const snap of rows.docs){const t=snap.data();if(t.hotFoodType!=='cooking_initial'||t.date<isoDate(new Date()))continue;
  const dow=new Date(t.date+'T12:00:00').getDay();if(dow===0||dow===6)continue;
  const first=firstMorningStarter(t.date,week,users);
  if(!first){skipped++;continue}
  if(await reconcileInitialCookingAssignment(t.date,first))changed++;
 }
 return {changed,skipped};
}
async function upsertHFTask(id,data){
  const ref=doc(db,'dailyTasks',id), snap=await getDoc(ref);
  if(snap.exists()) return {id,...snap.data()};
  const assignee=data.assignedTo?null:await chooseAssignee(data.date,data.sourceTime||data.checkpoint||'06:00');
  const row={hotFood:true,reportCategory:'Hot Food',status:'pending',photoRequired:false,effortMinutes:5,assignedTo:assignee?.id||'',assignedName:assignee?.name||'Unassigned',...data,createdAt:serverTimestamp(),updatedAt:serverTimestamp()};
  return runTransaction(db,async tx=>{const snap=await tx.get(ref);if(snap.exists())return {id,...snap.data()};tx.set(ref,row);return {id,...row};});
}
async function cancelLegacyTemperatureTasks(date){
  // The controlled Hot Food module replaces the old fixed :30 temperature tasks.
  // Cancel only today's generated daily instances; weekly templates, assignees, effort and times remain untouched.
  const q=await getDocs(query(collection(db,'dailyTasks'),where('date','==',date)));
  for(const d of q.docs){
    const x=d.data();
    const legacy=!x.hotFood && /^Check hot food temperature\s+\d{1,2}:\d{2}$/i.test(String(x.taskName||'').trim());
    if(legacy&&activeStatus(x)) await updateDoc(d.ref,{status:'cancelled',cancelReason:'Replaced by controlled Hot Food compliance workflow',updatedAt:serverTimestamp()});
  }
}

const LEGACY_HF_NAME=/^Check hot food temperature\s+\d{1,2}:\d{2}$/i;
// One-time, history-preserving transition. Deactivate the old *future template
// rules*, rather than merely hiding their daily instances (which would
// otherwise be regenerated by schedule reconciliation).
export async function retireLegacyHotFoodTemplates(effectiveFrom){
  const cfg=await getHotFoodConfig();if(cfg.enabled!==true)return {retired:0};
  const marker=doc(db,'system','hotFoodLegacyTemplateRetirementV4'),state=await getDoc(marker);
  if(state.exists()&&state.data()?.done===true)return {retired:0,alreadyDone:true};
  const templates=(await getWeeklyTemplate()).filter(t=>LEGACY_HF_NAME.test(String(t.taskName||'').trim()));
  let retired=0;
  for(const t of templates){
    const schedule=structuredClone(t.schedule||{});
    let changed=false;
    for(const day of ['Mon','Tue','Wed','Thu','Fri','Sat','Sun']){
      const entry=schedule[day];if(!entry)continue;
      const versions=Array.isArray(entry.versions)?entry.versions:[];
      if(versions.some(v=>v.effectiveFrom===effectiveFrom&&v.active===false))continue;
      if(!versions.some(v=>v.active!==false))continue;
      for(const v of versions){if(v.active!==false&&!v.effectiveTo&&String(v.effectiveFrom||'')<effectiveFrom)v.effectiveTo=previousDate(effectiveFrom);}
      versions.push({effectiveFrom,active:false,slotId:'',assigneeId:'',assigneeKey:'',legacyAssignee:'',effortMinutes:null,sourceTime:''});
      schedule[day]={...entry,versions};changed=true;
    }
    if(changed){await updateDoc(doc(db,'weeklyTemplates',t.id),{schedule,updatedAt:serverTimestamp()});retired++;}
  }
  // Cancel only future/pending snapshots; never delete or alter completed history.
  const future=await getDocs(query(collection(db,'dailyTasks'),where('date','>=',effectiveFrom)));
  for(const d of future.docs){const x=d.data();if(!x.hotFood&&LEGACY_HF_NAME.test(String(x.taskName||'').trim())&&activeStatus(x))await updateDoc(d.ref,{status:'cancelled',cancelReason:'Legacy Hot Food fixed check retired; replaced by controlled workflow',updatedAt:serverTimestamp()});}
  await setDoc(marker,{done:true,effectiveFrom,retired,updatedAt:serverTimestamp()});
  return {retired};
}
function previousDate(value){const d=new Date(value+'T12:00:00');d.setDate(d.getDate()-1);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
export async function ensureHotFoodDay(date){
  const cfg=await getHotFoodConfig(); if(!cfg.enabled) return;
  try{await retireLegacyHotFoodTemplates(isoDate(new Date()));}
  catch(error){console.warn('Legacy Hot Food template retirement could not finish; daily workflow remains available',error);}
  await cancelLegacyTemperatureTasks(date);
  const dow=new Date(date+'T12:00:00').getDay();
  // Saturday/Sunday are manual-start days: no automatic Initial/Second Cooking tasks.
  if(dow===0||dow===6){
    const q=await getDocs(query(collection(db,'dailyTasks'),where('date','==',date)));
    for(const d of q.docs){
      const x=d.data();
      if(x.hotFood===true&&['cooking_initial','cooking_second'].includes(x.hotFoodType)&&activeStatus(x))
        await updateDoc(d.ref,{status:'cancelled',cancelReason:'Weekend Hot Food is manual start',updatedAt:serverTimestamp()});
    }
    await reconcileHotFoodDay(date);
    return;
  }
  const s=hotFoodSchedule(date),clock=cfg.initialCookingTime||s.initial;
  const [availability,users]=await Promise.all([getStaffAvailability(),getUsers()]);
  const chosen=firstMorningStarter(date,availability?.week||{},users);
  // No fallback to an old fixed weekday owner: an unknown rota is not permission to guess.
  await upsertHFTask(`hf_${date}_initial`,{date,taskName:'Initial Cooking',hotFoodType:'cooking_initial',sourceTime:clock,checkpoint:clock,slotId:slotForClock(clock,date),effortMinutes:Number(cfg.initialCookingEffortMinutes||15),assignedTo:chosen?.id||'',assignedName:chosen?.name||'Unassigned',originalAssignedTo:chosen?.id||'',originalAssignedName:chosen?.name||'Unassigned',assignmentSource:'morning_rota'});
  if(chosen)await reconcileInitialCookingAssignment(date,chosen);
  // V4.3: top-ups are staff-initiated with the always-available Start Cooking button.
  // Retire only the old incomplete automatic prompt. Never rewrite completed records.
  const oldTopUp=doc(db,'dailyTasks',`hf_${date}_second`);
  const oldSnap=await getDoc(oldTopUp);
  if(oldSnap.exists() && activeStatus(oldSnap.data()))
    await updateDoc(oldTopUp,{status:'cancelled',cancelReason:'Automatic 10:00 top-up retired; use Start Cooking',updatedAt:serverTimestamp()});
  await reconcileHotFoodDay(date);
}
async function batchesForDate(date){const s=await getDocs(query(collection(db,'hotFoodBatches'),where('date','==',date)));return s.docs.map(d=>({id:d.id,...d.data()}));}
export async function getActiveBatches(date){return (await batchesForDate(date)).filter(x=>x.status==='active');}

async function cancelFutureTemperatureTasks(date,afterTime,reason='No active Hot Food remains'){
  const q=await getDocs(query(collection(db,'dailyTasks'),where('date','==',date)));
  for(const d of q.docs){const x=d.data();if(x.hotFood===true&&x.hotFoodType==='temperature_check'&&activeStatus(x)&&mins(x.sourceTime)>mins(afterTime))await updateDoc(d.ref,{status:'cancelled',cancelReason:reason,updatedAt:serverTimestamp()});}
}
async function cancelBatchExpiryTask(date,batchId,reason){
  const ref=doc(db,'dailyTasks',`hf_${date}_expiry_${batchId}`),snap=await getDoc(ref);if(snap.exists()&&activeStatus(snap.data()))await updateDoc(ref,{status:'cancelled',cancelReason:reason||'Batch closed before expiry',updatedAt:serverTimestamp()});
}
async function checksForDate(date){const s=await getDocs(query(collection(db,'hotFoodChecks'),where('date','==',date)));return s.docs.map(d=>({id:d.id,...d.data()}));}

// Each cooking event owns its own temperature schedule. Fixed hourly check
// templates are retired without editing old completed records.
export function displayCheckTimes(startTime,holdingMinutes=240){
  const start=mins(startTime),limit=Number(holdingMinutes);if(start===null||!Number.isFinite(limit))return [];
  const times=[];for(let n=start+60;n<start+limit;n+=60)times.push(hm(n));return times;
}
// End-of-day administrative closure. At 23:00 the app automatically closes
// UNFINISHED forms, never fabricates a temperature reading, and attributes
// unsold stock to system-calculated waste (disposal is NOT falsely confirmed).
// Idempotent Firestore transactions prevent duplicate quantities on reconnection.
export async function closeHotFoodAtCutoff(date){
  if(!cutoffElapsed(date))return {closed:false,reason:'Before 23:00'};
  const cfg=await getHotFoodConfig();if(!cfg.enabled)return {closed:false,reason:'Module disabled'};
  const state=await getDoc(doc(db,'hotFoodDayState',date));
  if(state.exists()&&state.data().hotFoodClosed===true)return {closed:true,alreadyClosed:true,wasteRecorded:0,tasksClosed:0};
  const batches=await batchesForDate(date);
  const sessions=new Set(batches.map(b=>b.sessionId).filter(Boolean));
  const logs=await getDocs(query(collection(db,'hotFoodChecks'),where('date','==',date)));
  const checkRows=logs.docs.map(d=>({id:d.id,...d.data()})).filter(x=>!x.isFourHourFinalCheck);
  let wasteRecorded=0,closedBatches=0;
  for(const b of batches){
    if(!['active','expired_pending_check'].includes(b.status))continue;
    // Prefer the latest SCHEDULED paper reading for this product, regardless
    // of when a colleague typed it into the application.
    const matches=checkRows.filter(c=>c.hotFoodSessionId===b.sessionId&&
      (c.readings||[]).some(r=>r.productId===b.productId))
      .sort((a,z)=>String((a.scheduledTimes||[]).at(-1)||'').localeCompare(String((z.scheduledTimes||[]).at(-1)||'')));
    const last=matches.at(-1);
    const reading=last?.readings?.find(r=>r.productId===b.productId);
    const proposed=reading&&Number.isInteger(Number(reading.qty))&&Number(reading.qty)>=0?Number(reading.qty):Number(b.remainingQty)||0;
    const ref=doc(db,'hotFoodBatches',b.id),auditRef=doc(db,'hotFoodAudit',`daily_close_${b.id}`);
    const result=await runTransaction(db,async tx=>{
      const current=await tx.get(ref),priorAudit=await tx.get(auditRef);
      if(!current.exists()||!['active','expired_pending_check'].includes(current.data().status)||priorAudit.exists())return {waste:0,closed:false};
      const x=current.data(),lastSystemQty=Math.max(0,Number(x.remainingQty)||0);
      const qty=Math.min(lastSystemQty,Math.max(0,proposed));
      tx.update(ref,{status:'closed',remainingQty:0,closeReason:qty>0?'daily_cutoff_auto_waste':'sold',
        quantityWasted:(Number(x.quantityWasted)||0)+qty,autoCloseWasteQty:qty,autoCloseStockBasis:last?'latest_scheduled_check':'last_system_balance',
        autoCloseAt:HOT_FOOD_DAILY_CUTOFF,autoCloseDate:date,autoCloseSystemCalculated:true,
        disposalConfirmed:qty>0?false:null,finalCheckRequired:false,
        closedAt:serverTimestamp(),updatedAt:serverTimestamp()});
      tx.set(auditRef,{type:'hot_food_daily_cutoff',date,scheduledCutoff:HOT_FOOD_DAILY_CUTOFF,
        details:{batchId:b.id,productName:x.productName,lastSystemQty,sourceCheckId:last?.id||'',
          lastScheduledCheck:(last?.scheduledTimes||[]).at(-1)||'',systemWasteQty:qty,
          physicalDisposalConfirmed:false,entryTimeNotAReading:true},
        actorUserId:'system',actorName:'23:00 Hot Food auto-close',createdAt:serverTimestamp(),createdAtMs:Date.now()});
      return {waste:qty,closed:true};
    });
    if(result.closed){closedBatches++;wasteRecorded+=result.waste;}
  }
  const base=await getDocs(query(collection(db,'dailyTasks'),where('date','==',date)));
  const source=await getDocs(query(collection(db,'dailyTasks'),where('hotFoodSourceDate','==',date)));
  const taskDocs=new Map([...base.docs,...source.docs].map(x=>[x.id,x]));
  // Include any session final tasks whose calendar date crosses midnight.
  for(const id of sessions){
    const related=await getDocs(query(collection(db,'dailyTasks'),where('hotFoodSessionId','==',id)));
    for(const d of related.docs)taskDocs.set(d.id,d);
  }
  let tasksClosed=0;
  for(const d of taskDocs.values()){
    const t=d.data();
    if(t.hotFood!==true||!['temperature_check','expiry','expiry_session'].includes(t.hotFoodType)||!activeStatus(t))continue;
    const did=await runTransaction(db,async tx=>{
      const snap=await tx.get(d.ref);if(!snap.exists()||!activeStatus(snap.data()))return false;
      tx.update(d.ref,{status:'cancelled',cancelReason:'Hot Food daily 23:00 closure — entry not submitted',
        closedBySystem:'hot_food_cutoff',closedScheduledTime:HOT_FOOD_DAILY_CUTOFF,updatedAt:serverTimestamp()});return true;
    });
    if(did)tasksClosed++;
  }
  await setDoc(doc(db,'hotFoodDayState',date),{date,hotFoodClosed:true,closingCutoff:HOT_FOOD_DAILY_CUTOFF,
    closingProcessedAt:serverTimestamp(),updatedAt:serverTimestamp()},{merge:true});
  return {closed:true,wasteRecorded,closedBatches,tasksClosed};
}

// Recovery is requested by foreground clients (General, Manager and Staff).
// No scheduled backend exists; catch up after downtime without double-counting.
export async function recoverOverdueHotFood(){
  const now=Date.now();if(backlogBusy||now-backlogLastCheckedAt<5*60*1000)return;
  backlogBusy=true;
  try{
    const cfg=await getHotFoodConfig();if(!cfg.enabled)return;
    const today=isoDate(new Date());
    const [active,expired,days]=await Promise.all([
      getDocs(query(collection(db,'hotFoodBatches'),where('status','==','active'))),
      getDocs(query(collection(db,'hotFoodBatches'),where('status','==','expired_pending_check'))),
      getDocs(query(collection(db,'hotFoodDayState'),where('hotFoodActive','==',true)))
    ]);
    const yesterday=previousDate(today);
    const unfinishedDays=days.docs.map(d=>d.data()).filter(d=>d.hotFoodClosed!==true).map(d=>d.date);
    const closedDates=[...new Set([yesterday,...unfinishedDays,...[...active.docs,...expired.docs].map(x=>x.data().date)]
      .filter(date=>date&&cutoffElapsed(date)))];
    for(const date of closedDates)await closeHotFoodAtCutoff(date);
    backlogLastCheckedAt=Date.now();
  }finally{backlogBusy=false;}
}

export async function reconcileHotFoodDay(date){
  const cfg=await getHotFoodConfig();if(!cfg.enabled)return;
  if(cutoffElapsed(date)){await closeHotFoodAtCutoff(date);return;}
  const all=await batchesForDate(date),active=all.filter(x=>x.status==='active');
  const today=isoDate(new Date()),now=Date.now();
  const snapshot=await getDocs(query(collection(db,'dailyTasks'),where('date','==',date)));
  const tasks=snapshot.docs.map(d=>({id:d.id,ref:d.ref,...d.data()}));
  for(const t of tasks){if(t.hotFood&&t.hotFoodType==='temperature_check'&&!t.hotFoodSessionId&&activeStatus(t))
    await updateDoc(t.ref,{status:'cancelled',cancelReason:'Replaced by batch-based hourly checks',updatedAt:serverTimestamp()});}
  // At the deadline, immediately block the batch from sale, but do NOT
  // turn the last known quantity into waste. Only staff's fourth-hour final
  // count may determine Sold Out (0) vs actual waste (>0).
  for(const b of active){
    const expiry=deadlineAt(date,b.timeOutOven,Number(cfg.holdingMinutes||240));
    if(expiry.getTime()>now)continue;
    const ref=doc(db,'hotFoodBatches',b.id),audit=doc(db,'hotFoodAudit',`final_check_due_${b.id}`);
    await runTransaction(db,async tx=>{
      const snap=await tx.get(ref);if(!snap.exists()||snap.data().status!=='active')return;
      const data=snap.data();
      tx.update(ref,{status:'expired_pending_check',closeReason:'expiry_final_check_pending',
        expiredAtTime:hm(mins(data.timeOutOven)+Number(cfg.holdingMinutes||240)),
        expiredAtDate:isoDate(expiry),finalCheckRequired:true,updatedAt:serverTimestamp()});
      tx.set(audit,{type:'expiry_final_check_due',details:{batchId:b.id,productName:data.productName,
        lastKnownQuantity:Number(data.remainingQty)||0,deadline:hm(mins(data.timeOutOven)+Number(cfg.holdingMinutes||240)),wasteNotYetRecorded:true},
        actorUserId:'system',actorName:'Four-hour deadline',createdAt:serverTimestamp(),createdAtMs:Date.now()});
    });
  }
  if(date===today)try{await recoverOverdueHotFood();}catch(error){console.warn('Hot Food daily cutoff recovery failed',error);}
  const remaining=all.filter(b=>b.status==='active'||b.status==='expired_pending_check'),sessions=new Map();
  for(const b of all){if(!b.sessionId||b.closeReason==='failed_core_waste')continue;if(!sessions.has(b.sessionId))sessions.set(b.sessionId,[]);sessions.get(b.sessionId).push(b);}
  const needAssignment=[...sessions].some(([sessionId,batches])=>displayCheckTimes(batches[0].timeOutOven,Number(cfg.holdingMinutes||240)).some((_,i)=>!tasks.some(t=>t.id===`hf_${date}_session_${sessionId}_check_${i+1}`)&&remaining.some(b=>b.sessionId===sessionId)));
  const [allPeople,availability,coverRules]=needAssignment?await Promise.all([getUsers(),getStaffAvailability(),getShiftCoverRules()]):[[],{},[]];
  const rota=availability?.week||{};
  const isWorking=(id,t)=>Boolean(id)&&parseShift(rota?.[id]?.[dayLower(date)]||'').some(x=>mins(t)>=x.a&&mins(t)<x.b);
  const covering=(owner,time)=>{
    const slot=slotForClock(time,date);
    const direct=tasks.filter(t=>t.shiftCoverScope==='date'&&t.shiftCoveredFromUserId===owner&&t.slotId===slot&&t.assignedTo).at(-1);
    if(direct)return direct.assignedTo;
    return coverRules.filter(r=>r.active!==false&&r.fromUserId===owner&&r.weekday===dayKey(date)&&r.slotId===slot&&String(r.effectiveFrom||'')<=date).sort((a,b)=>String(a.effectiveFrom).localeCompare(String(b.effectiveFrom))).at(-1)?.toUserId||'';
  };
  for(const [sessionId,batches] of sessions){
    let owner=batches[0].createdByUserId||'',ownerName=batches[0].createdByName||'Unassigned';
    const hours=displayCheckTimes(batches[0].timeOutOven,Number(cfg.holdingMinutes||240));
    const acrossMidnight=batches[0].finalCheckMode==='session'&&hours.some((_,i)=>isoDate(deadlineAt(date,batches[0].timeOutOven,(i+1)*60))!==date);
    const sessionTasks=acrossMidnight?(await getDocs(query(collection(db,'dailyTasks'),where('hotFoodSessionId','==',sessionId)))).docs.map(d=>({id:d.id,ref:d.ref,...d.data()})):tasks;
    const liveAt=i=>remaining.some(b=>b.sessionId===sessionId&&mins(b.timeOutOven)+Number(cfg.holdingMinutes||240)>mins(batches[0].timeOutOven)+(i+1)*60);
    for(let i=0;i<hours.length;i++){
      const time=hours[i],checkDate=isoDate(deadlineAt(date,batches[0].timeOutOven,(i+1)*60));
      const id=`hf_${date}_session_${sessionId}_check_${i+1}`,old=sessionTasks.find(t=>t.id===id);
      if(!liveAt(i)){
        if(old&&activeStatus(old)){
          // Cancel only genuinely unnecessary FUTURE checks; already-due
          // paper entries remain available until the 23:00 cutoff.
          const at=deadlineAt(date,batches[0].timeOutOven,(i+1)*60);
          if(at.getTime()>now)await updateDoc(old.ref,{status:'cancelled',cancelReason:'All session food sold out before this check',updatedAt:serverTimestamp()});
        }
        continue;
      }
      if(old){
        if(old.status==='missed'&&old.missedReason==='No reading recorded before four-hour deadline')
          await updateDoc(old.ref,{status:'pending',missedReason:'',updatedAt:serverTimestamp()});
        if(old.assignedTo){owner=old.assignedTo;ownerName=old.assignedName||ownerName;}
        continue;
      }
      // The cook is responsible until unavailable; never revert to them after
      // confirmed cover or workload-balanced takeover.
      if(!isWorking(owner,time)){
        const cover=covering(owner,time),replacement=cover?allPeople.find(x=>x.id===cover):await chooseAssignee(date,time);
        if(replacement){owner=replacement.id;ownerName=replacement.name||'Unassigned';}
      }
      await upsertHFTask(id,{date:checkDate,hotFoodSourceDate:date,scheduledDate:checkDate,
        taskName:'Hot Food Hourly Display Check',hotFoodType:'temperature_check',hotFoodSessionId:sessionId,
        sourceTime:time,checkpoint:time,slotId:slotForClock(time,checkDate),
        effortMinutes:5,assignedTo:owner,assignedName:ownerName});
    }
  }
  // New sessions have ONE final task for every active/expired food item.
  // Older sessions continue to use their pre-existing individual expiry tasks.
  for(const [sessionId,batches] of sessions){
    if(batches[0].finalCheckMode!=='session')continue;
    const stillOpen=batches.some(b=>b.status==='active'||b.status==='expired_pending_check');
    if(!stillOpen){
      // A sold-out session needs no fourth-hour final check.
      const dueDate=isoDate(deadlineAt(date,batches[0].timeOutOven,Number(cfg.holdingMinutes||240)));
      const ref=doc(db,'dailyTasks',`hf_${dueDate}_session_${sessionId}_final`),prior=await getDoc(ref);
      if(prior.exists()&&activeStatus(prior.data()))await updateDoc(ref,{status:'cancelled',cancelReason:'All session products sold out or closed before deadline',updatedAt:serverTimestamp()});
      continue;
    }
    const due=deadlineAt(date,batches[0].timeOutOven,Number(cfg.holdingMinutes||240));
    const dueDate=isoDate(due),clock=hm(mins(batches[0].timeOutOven)+Number(cfg.holdingMinutes||240));
    const id=`hf_${dueDate}_session_${sessionId}_final`;
    if(tasks.some(t=>t.id===id))continue;
    const last=tasks.filter(t=>t.hotFoodSessionId===sessionId&&t.hotFoodType==='temperature_check').sort((a,z)=>String(a.sourceTime).localeCompare(String(z.sourceTime))).at(-1);
    await upsertHFTask(id,{date:dueDate,scheduledDate:dueDate,taskName:'4-Hour Final Temperature & Quantity Check',
      hotFoodType:'expiry_session',hotFoodSessionId:sessionId,sourceTime:clock,checkpoint:clock,
      slotId:slotForClock(clock,dueDate),effortMinutes:5,
      assignedTo:last?.assignedTo||batches[0].createdByUserId||'',assignedName:last?.assignedName||batches[0].createdByName||'Unassigned'});
  }
  for(const b of all){
    if(b.finalCheckMode==='session')continue;
    const exp=mins(b.timeOutOven)+Number(cfg.holdingMinutes||240);
    if(b.closeReason==='sold'||b.closeReason==='failed_core_waste'||b.disposalConfirmed===true)continue;
    if(b.status!=='active'&&b.status!=='expired_pending_check'&&b.closeReason!=='expiry_waste_pending_disposal')continue;
    const dueDate=isoDate(deadlineAt(date,b.timeOutOven,Number(cfg.holdingMinutes||240)));
    const taskId=`hf_${dueDate}_expiry_${b.id}`;
    if(tasks.some(t=>t.id===taskId))continue;
    const last=tasks.filter(t=>t.hotFoodSessionId===b.sessionId&&t.hotFoodType==='temperature_check').sort((a,z)=>String(a.sourceTime).localeCompare(String(z.sourceTime))).at(-1);
    await upsertHFTask(taskId,{date:dueDate,taskName:`4-Hour Final Temperature & Quantity Check — ${b.productName}`,hotFoodType:'expiry',hotFoodBatchId:b.id,sourceTime:hm(exp),checkpoint:hm(exp),slotId:slotForClock(hm(exp),dueDate),effortMinutes:3,assignedTo:last?.assignedTo||b.createdByUserId||'',assignedName:last?.assignedName||b.createdByName||'Unassigned'});
  }
}

export async function cookingDefaults(date,type='initial'){
  const products=await getHotFoodProducts({includeInactive:false});
  if(type!=='initial')return {products,planned:[]};
  const plan=await getInitialCookingPlan(), key=dayKey(date);
  const planned=products.map(p=>({productId:p.id,productName:p.name,qty:Number(plan?.[p.id]?.[key]||plan?.[key]?.[p.id]||0)})).filter(x=>x.qty>0);
  return {products,planned};
}

export async function submitCooking({date,taskId,actor,timeOutOven,items,noCooking=false,noCookingReason='',noCookingComment='',source='scheduled',submissionId=''}){
  requireEntryWindow(date);
  if(await isHotFoodWeekLocked(date))throw new Error('This compliance week has been signed off. Ask a Manager to reopen the week.');
  const cfg=await getHotFoodConfig(); if(!cfg.enabled)throw new Error('Hot Food is disabled.');
  if(!validTime(timeOutOven))throw new Error('Enter a valid cooking-completed/display-start time (HH:MM).');
  if(!noCooking&&date===isoDate(new Date())&&mins(timeOutOven)>mins(nowHM()))throw new Error('Cooking completion cannot be later than the current time. Correct the time and try again.');
  if(noCooking){
    const allowed=['no_stock','equipment_problem','manager_instruction','other'];
    if(!taskId||source!=='cooking_initial')throw new Error('No cooking required applies only to the planned Initial Cooking task.');
    if(!allowed.includes(noCookingReason))throw new Error('Select a reason for No cooking required.');
    if(noCookingReason==='other'&&!String(noCookingComment||'').trim())throw new Error('Explain why cooking was not required.');
    const existing=await getDoc(doc(db,'dailyTasks',taskId));
    if(existing.exists()&&existing.data().status==='completed')throw new Error('Initial Cooking has already been completed. Refresh the task list.');
    await completeTask(taskId,actor,{hotFoodResult:'no_cooking',noCookingReason,noCookingComment:String(noCookingComment||'').trim()});
    // A planned cooking task may be skipped without touching a different cooking session.
    await setDoc(doc(db,'hotFoodDayState',date),{date,initialCancelled:true,updatedAt:serverTimestamp()},{merge:true});
    await addHotFoodAudit('no_cooking_required',{date,taskId,source,reason:noCookingReason,comment:String(noCookingComment||'').trim()},actor);
    return {batches:[]};
  }
  const valid=(items||[]).filter(x=>Number(x.qty)>0);
  if(!valid.length)throw new Error('Add at least one cooked product or choose No cooking required.');
  for(const x of valid){
    const readings=(Array.isArray(x.coreReadings)?x.coreReadings:[x.coreTempC]).map(Number).filter(Number.isFinite);
    if(!readings.length)throw new Error(`Enter core temperature for ${x.productName}.`);
    if(readings.some(value=>value<-50||value>200))throw new Error(`Core reading for ${x.productName} must be between −50°C and 200°C.`);
    x.coreReadings=readings;x.coreTempC=readings[readings.length-1];
    if(Number(x.coreTempC)<Number(cfg.corePassC)&&!x.wasteFailed)throw new Error(`${x.productName} is below ${cfg.corePassC}°C. Reheat/retest and add the new reading, or choose Waste if failed.`);
  }
  // Cooking, its products and the cooking session commit together. Retries of the
  // SAME form use a stable submissionId, never creating extra cooking sessions.
  const suffix=String(submissionId||`${Date.now()}_${Math.random().toString(36).slice(2,8)}`).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,80);
  const sessionId=`hfs_${date}_${suffix}`;
  const scheduledCookingTime=source==='cooking_initial'?(cfg.initialCookingTime||'06:00'):'';
  const made=valid.map((x,i)=>{
    const id=`hfb_${date}_${suffix}_${i}`;
    const failed=Number(x.coreTempC)<Number(cfg.corePassC);
    return {id,date,sessionId,finalCheckMode:'session',scheduledCookingTime,
      productId:x.productId,productName:x.productName,qtyCooked:Number(x.qty),remainingQty:failed?0:Number(x.qty),
      coreTempC:Number(x.coreTempC),coreReadings:x.coreReadings,timeOutOven,
      status:failed?'closed':'active',closeReason:failed?'failed_core_waste':'',quantityWasted:failed?Number(x.qty):0,
      source,createdByUserId:actor.id,createdByName:actor.name,createdAt:serverTimestamp(),createdAtMs:Date.now()};
  });
  const sessionRef=doc(db,'hotFoodSessions',sessionId);
  const fresh=await runTransaction(db,async tx=>{
    const prior=await tx.get(sessionRef);
    if(prior.exists())return false;
    if(taskId){
      const sourceRef=doc(db,'dailyTasks',taskId),sourceTask=await tx.get(sourceRef);
      if(!sourceTask.exists())throw new Error('The Initial Cooking task no longer exists. Refresh the schedule.');
      const priorSession=sourceTask.data().hotFoodSessionId||'';
      if(sourceTask.data().status==='completed'||(priorSession&&priorSession!==sessionId))
        throw new Error('Initial Cooking is already closed or linked to another batch. Use Start Cooking for additional cooking.');
      // Reserve this task for this cooking form. Concurrent devices cannot
      // create separate sessions for the same Initial Cooking task.
      tx.update(sourceRef,{hotFoodSessionId:sessionId,updatedAt:serverTimestamp()});
    }
    for(const row of made){const {id,...fields}=row;tx.set(doc(db,'hotFoodBatches',id),fields);}
    tx.set(sessionRef,{date,timeOutOven,scheduledCookingTime,finalCheckMode:'session',source,taskId:taskId||'',
      batchIds:made.map(x=>x.id),createdByUserId:actor.id,createdByName:actor.name,
      createdAt:serverTimestamp(),createdAtMs:Date.now()});
    return true;
  });
  await setDoc(doc(db,'hotFoodDayState',date),{date,hotFoodActive:true,
    ...(source==='cooking_initial'?{initialCancelled:false}:{}),updatedAt:serverTimestamp()},{merge:true});
  if(taskId){
    const task=await getDoc(doc(db,'dailyTasks',taskId));
    if(task.exists()&&task.data().status==='completed'&&task.data().hotFoodSessionId!==sessionId)
      throw new Error('Initial Cooking was already completed using a different session. Refresh and contact the manager.');
    if(!task.exists()||task.data().status!=='completed')await completeTask(taskId,actor,{hotFoodSessionId:sessionId});
  }else{
    // A completed informational record is visible in General View after each top-up.
    const previous=(await batchesForDate(date)).filter(b=>b.sessionId!==sessionId);
    const count=new Set(previous.map(b=>b.sessionId).filter(Boolean)).size+1;
    const recordRef=doc(db,'dailyTasks',`hf_${date}_cooking_session_${sessionId}`),existing=await getDoc(recordRef);
    if(!existing.exists())await setDoc(recordRef,{
      date,taskName:count===2?'Second Cooking Started':`Additional Cooking Started — Session ${count}`,
      hotFood:true,hotFoodType:'cooking_additional_record',hotFoodSessionId:sessionId,
      reportCategory:'Hot Food',sourceTime:timeOutOven,checkpoint:timeOutOven,
      slotId:slotForClock(timeOutOven,date),effortMinutes:0,
      assignedTo:actor.id||'',assignedName:actor.name||'Staff',status:'completed',
      completedByUserId:actor.id||'',completedByName:actor.name||'Staff',
      completedAt:serverTimestamp(),createdAt:serverTimestamp(),updatedAt:serverTimestamp()});
  }
  // The audit record also uses the deterministic session ID: repeated submissions
  // won't double-report the event. Actual entry is createdAt; scheduled cooking
  // and actual Time Out Oven remain distinct.
  const auditRef=doc(db,'hotFoodAudit',`cooking_${sessionId}`);
  const existingAudit=await getDoc(auditRef);
  if(!existingAudit.exists())await setDoc(auditRef,{type:'cooking_recorded',
    details:{date,sessionId,scheduledCookingTime,timeOutOven,
      items:valid.map(x=>({productId:x.productId,productName:x.productName,qty:Number(x.qty),
        coreTempC:Number(x.coreTempC),coreReadings:x.coreReadings}))},
    actorUserId:actor.id,actorName:actor.name,createdAt:serverTimestamp(),createdAtMs:Date.now()});
  let schedulePending=false;
  try{await reconcileHotFoodDay(date);}catch(error){
    // Never encourage resubmission of cooking already safely committed.
    console.error('Cooking saved but automatic hourly scheduling must retry',error);
    schedulePending=true;
  }
  return {sessionId,batches:made,schedulePending,alreadyRecorded:!fresh};
}

export async function getOverdueTemperatureTasks(date,currentTask){
  // Never complete another session's checkpoint as a side-effect of this one.
  return [currentTask];
}
export async function temperatureCheckContext(date,scheduledTime,sessionId='',scheduledDate=date){
  const cfg=await getHotFoodConfig();
  const all=await batchesForDate(date);
  const clock=mins(scheduledTime)+(scheduledDate>date?1440:0);
  const eligible=all.filter(b=>(!sessionId||b.sessionId===sessionId)&&
    mins(b.timeOutOven)<=clock&&mins(b.timeOutOven)+Number(cfg.holdingMinutes||240)>clock&&b.closeReason!=='failed_core_waste');
  const historical=sessionId?(await getDocs(query(collection(db,'hotFoodChecks'),where('hotFoodSessionId','==',sessionId))))
    .docs.map(d=>({id:d.id,...d.data()})).filter(x=>!x.isFourHourFinalCheck):[];
  const by=new Map();
  for(const b of eligible){
    let x=by.get(b.productId);
    if(!x){x={productId:b.productId,productName:b.productName,currentSystemQty:0,batches:[]};by.set(b.productId,x);}
    x.batches.push(b);
  }
  for(const x of by.values()){
    // A delayed paper reading uses the latest earlier scheduled reading,
    // not a current physical stock of zero after the final check.
    const earlier=historical.filter(c=>{
      const source=(c.scheduledTimes||[]).at(-1)||'';
      return source&&mins(source)<mins(scheduledTime)&&(c.readings||[]).some(r=>r.productId===x.productId);
    }).sort((a,z)=>mins((a.scheduledTimes||[]).at(-1))-mins((z.scheduledTimes||[]).at(-1)));
    const previous=earlier.at(-1)?.readings?.find(r=>r.productId===x.productId);
    const starting=x.batches.reduce((n,b)=>n+Number(b.qtyCooked||0),0);
    const current=x.batches.reduce((n,b)=>n+Number(b.remainingQty||0),0);
    x.currentSystemQty=previous?Number(previous.qty):sessionId?Math.max(current,starting):current;
  }
  return {config:cfg,products:[...by.values()]};
}

async function applyFifo(date,productId,targetQty,{wasteQty=0,reason='',sellOutTime='',sellOutTimes={}},actor,sessionId=''){
  const batches=(await getActiveBatches(date)).filter(b=>b.productId===productId&&(!sessionId||b.sessionId===sessionId)).sort((a,b)=>mins(a.timeOutOven)-mins(b.timeOutOven));
  let system=batches.reduce((a,b)=>a+(+b.remainingQty||0),0), sold=Math.max(0,system-Number(targetQty)), waste=Math.max(0,Number(wasteQty)||0);
  let soldLeft=sold,wasteLeft=waste;
  for(const b of batches){let rem=+b.remainingQty||0; const s=Math.min(rem,soldLeft);rem-=s;soldLeft-=s; const w=Math.min(rem,wasteLeft);rem-=w;wasteLeft-=w; const patch={remainingQty:rem,updatedAt:serverTimestamp()}; if(rem<=0){patch.status='closed';patch.closedAt=serverTimestamp(); if(w>0){patch.closeReason='waste';patch.quantityWasted=(+b.quantityWasted||0)+w;}else{patch.closeReason='sold';patch.sellOutTime=sellOutTimes?.[b.id]||sellOutTime||nowHM();}} else if(w>0)patch.quantityWasted=(+b.quantityWasted||0)+w; await updateDoc(doc(db,'hotFoodBatches',b.id),patch);if(rem<=0)await cancelBatchExpiryTask(date,b.id,patch.closeReason==='sold'?'Batch sold out before expiry':'Batch closed by waste before expiry');}
  return {sold,wasted:waste,remaining:Math.max(0,Number(targetQty)-waste)};
}
export async function submitTemperatureCheck({date,taskId,taskIds,actor,scheduledTimes,actualReadingTime,readings,sessionId='',sourceDate=date}){
  if(await isHotFoodWeekLocked(sourceDate))throw new Error('This compliance week has been signed off. Ask a Manager to reopen the week.');
  requireEntryWindow(sourceDate);
  const cfg=await getHotFoodConfig();
  const sessionBatches=sessionId?(await batchesForDate(sourceDate)).filter(b=>b.sessionId===sessionId):[];
  // After expiry, late entries are audit-only, never stock/sale adjustments.
  // The four-hour sale restriction is NOT extended by permitting paper logs.
  const afterDeadline=sessionBatches.some(b=>deadlineAt(b.date,b.timeOutOven,Number(cfg.holdingMinutes||240)).getTime()<=Date.now()||b.status!=='active');
  const previousLogs=sessionId?(await getDocs(query(collection(db,'hotFoodChecks'),where('hotFoodSessionId','==',sessionId)))).docs
    .map(x=>x.data()).filter(x=>!x.isFourHourFinalCheck):[];
  const lastScheduled=previousLogs.map(x=>(x.scheduledTimes||[]).at(-1)||'').filter(Boolean).sort().at(-1)||'';
  const isOutOfOrder=Boolean(lastScheduled&&lastScheduled>String((scheduledTimes||[]).at(-1)||''));
  const auditOnly=afterDeadline||isOutOfOrder;
  if(!validTime(actualReadingTime))throw new Error('Enter a valid actual reading time (HH:MM).');
  if(date===isoDate(new Date())&&mins(actualReadingTime)>mins(nowHM()))throw new Error('Actual reading time cannot be in the future. Correct it and try again.');
  for(const r of readings){
    if(Number(r.qty)<0)throw new Error('Current quantity cannot be negative.');
    if(Number(r.qty)>0&&(r.temperatureC===null||r.temperatureC===''||!Number.isFinite(Number(r.temperatureC))))throw new Error(`Enter temperature for ${r.productName}.`);
    if(Number(r.qty)>0&&(Number(r.temperatureC)<-50||Number(r.temperatureC)>200))throw new Error(`Check the temperature entered for ${r.productName} (−50°C to 200°C).`);
    if(Number(r.wasteQty||0)<0||Number(r.wasteQty||0)>Number(r.qty))throw new Error(`Waste quantity for ${r.productName} must be between 0 and Current Qty.`);
    if(Number(r.wasteQty||0)>0&&!r.wasteReason)throw new Error(`Select a waste/removal reason for ${r.productName}.`);
    if(r.wasteReason==='other'&&!String(r.wasteComment||'').trim())throw new Error(`Add a short comment for Other waste reason (${r.productName}).`);
    for(const [batchId,t] of Object.entries(r.sellOutTimes||{})){const b=(await expiryContext(batchId));if(!/^\d{2}:\d{2}$/.test(t)||mins(t)<mins(b.timeOutOven)||mins(t)>mins(actualReadingTime))throw new Error(`Sell Out Time for ${r.productName} must be between ${b.timeOutOven} and ${actualReadingTime}.`);}
  }
  const currentStock=(await getActiveBatches(sourceDate)).filter(b=>!sessionId||b.sessionId===sessionId);
  const ctx=await temperatureCheckContext(sourceDate,(scheduledTimes||[]).at(-1)||'',sessionId,date);
  for(const r of readings){const stock=auditOnly?(ctx.products.find(p=>p.productId===r.productId)?.currentSystemQty??0):
    currentStock.filter(b=>b.productId===r.productId).reduce((x,b)=>x+(Number(b.remainingQty)||0),0);
    if(Number(r.qty)>stock)throw new Error(`${r.productName}: quantity exceeds the previous recorded balance. Review the paper entry.`);
  }
  const existing=await getDoc(doc(db,'dailyTasks',taskId));
  if(!existing.exists()||!activeStatus(existing.data()))throw new Error('This check was already completed or closed. Refresh the tasks.');
  // Backfilled paper logs are historical observations, not fresh sales.
  // Commit the log and task completion atomically with a deterministic ID.
  if(auditOnly){
    const eventId=`hfc_late_${taskId}`;
    const results=readings.map(r=>({...r,failed:Number(r.qty)>0&&Number(r.temperatureC)<Number(cfg.holdingPassC),
      historicalBackfill:true,sold:0,wasted:0,remaining:Number(r.qty)}));
    await runTransaction(db,async tx=>{
      const taskRef=doc(db,'dailyTasks',taskId),checkRef=doc(db,'hotFoodChecks',eventId);
      const [taskSnap,checkSnap]=await Promise.all([tx.get(taskRef),tx.get(checkRef)]);
      if(!taskSnap.exists()||!activeStatus(taskSnap.data())||checkSnap.exists())
        throw new Error('This paper-record entry has already been submitted. Refresh the tasks.');
      tx.set(checkRef,{date,scheduledTimes,actualReadingTime,actualEntryDate:isoDate(new Date()),
        historicalBackfill:true,hotFoodSessionId:sessionId,readings:results,
        performedByUserId:actor.id,performedByName:actor.name,createdAt:serverTimestamp(),createdAtMs:Date.now()});
      tx.update(taskRef,{status:'completed',completedAt:serverTimestamp(),completedByUserId:actor.id,
        completedByName:actor.name,hotFoodCheckId:eventId,actualReadingTime,
        entryMode:'paper_backfill',updatedAt:serverTimestamp()});
      tx.set(doc(db,'taskCompletionLedger',taskId),{taskId,date,status:'completed',
        completedAt:serverTimestamp(),completedByUserId:actor.id,completedByName:actor.name,updatedAt:serverTimestamp()});
      tx.set(doc(db,'hotFoodAudit',`temperature_${eventId}`),{type:'temperature_check_paper_backfill',
        details:{date,sourceDate,eventId,sessionId,scheduledTimes,actualReadingTime,
          noStockAdjustment:true,readings:results},actorUserId:actor.id,actorName:actor.name,
        createdAt:serverTimestamp(),createdAtMs:Date.now()});
    });
    await reconcileHotFoodDay(sourceDate);
    return results;
  }
  const eventId=`hfc_${date}_${Date.now()}_${Math.random().toString(36).slice(2,7)}`; const results=[];
  for(const r of readings){
    const fail=Number(r.qty)>0&&Number(r.temperatureC)<Number(cfg.holdingPassC); const waste=fail?Number(r.qty):Number(r.wasteQty||0);
    const stock=auditOnly?{sold:0,wasted:0,remaining:Number(r.qty),historicalBackfill:true}:
      await applyFifo(sourceDate,r.productId,Number(r.qty),{wasteQty:waste,reason:fail?'temperature_failure':r.wasteReason||'',sellOutTime:r.sellOutTime||actualReadingTime,sellOutTimes:r.sellOutTimes||{}},actor,sessionId);
    results.push({...r,failed:fail,...stock});
  }
  await setDoc(doc(db,'hotFoodChecks',eventId),{date,scheduledTimes,actualReadingTime,actualEntryDate:isoDate(new Date()),historicalBackfill:auditOnly,hotFoodSessionId:sessionId,readings:results,performedByUserId:actor.id,performedByName:actor.name,createdAt:serverTimestamp(),createdAtMs:Date.now()});
  for(const id of (taskIds?.length?taskIds:(taskId?[taskId]:[])))await completeTask(id,actor,{hotFoodCheckId:eventId,actualReadingTime});
  await addHotFoodAudit('temperature_check_recorded',{date,sourceDate,eventId,sessionId,scheduledTimes,actualReadingTime,historicalBackfill:auditOnly,readings:results},actor);
  if(!(await getActiveBatches(sourceDate)).length)await cancelFutureTemperatureTasks(sourceDate,actualReadingTime);
  await reconcileHotFoodDay(sourceDate);return results;
}

export async function expiryContext(batchId){const s=await getDoc(doc(db,'hotFoodBatches',batchId));if(!s.exists())throw new Error('Batch not found.');return {id:s.id,...s.data()};}

// New session-level fourth-hour task. One form/transaction records all product
// outcomes and physical-disposal acknowledgement; no separate reminder is generated.
export async function sessionFinalContext(sessionId){
  const snapshot=await getDoc(doc(db,'hotFoodSessions',sessionId));
  if(!snapshot.exists()||snapshot.data().finalCheckMode!=='session')throw new Error('Cooking session not found.');
  const session={id:sessionId,...snapshot.data()};
  const ids=Array.isArray(session.batchIds)?session.batchIds:[];
  const batches=(await Promise.all(ids.map(async id=>{const b=await getDoc(doc(db,'hotFoodBatches',id));return b.exists()?{id,...b.data()}:null;}))).filter(Boolean);
  return {session,batches};
}
export async function submitSessionFinalCheck({taskId,sessionId,actor,readings,actualReadingTime,disposalConfirmed=false}){
  if(!validTime(actualReadingTime))throw new Error('Enter the actual check time (HH:MM).');
  const {session,batches}=await sessionFinalContext(sessionId);
  requireEntryWindow(session.date);
  if(await isHotFoodWeekLocked(session.date))throw new Error('This compliance week is signed off. Ask a Manager to reopen it.');
  const cfg=await getHotFoodConfig(),deadline=deadlineAt(session.date,session.timeOutOven,Number(cfg.holdingMinutes||240));
  if(Date.now()<deadline.getTime())throw new Error('The four-hour final check is not due yet.');
  const at=isoDate(new Date());
  if(at===isoDate(deadline)&&mins(actualReadingTime)<mins(hm(mins(session.timeOutOven)+Number(cfg.holdingMinutes||240))))
    throw new Error('Final check time cannot precede the scheduled four-hour deadline.');
  if(at===isoDate(new Date())&&mins(actualReadingTime)>mins(nowHM()))throw new Error('Check time cannot be in the future.');
  const open=batches.filter(b=>b.status==='expired_pending_check'&&b.closeReason==='expiry_final_check_pending');
  if(!open.length)throw new Error('No products awaiting a final check. Refresh the list.');
  if(readings.length!==open.length||new Set(readings.map(r=>r.batchId)).size!==open.length)
    throw new Error('Enter final quantities for every product still awaiting a check.');
  let totalWaste=0;
  for(const b of open){
    const r=readings.find(x=>x.batchId===b.id);
    if(!r||!Number.isInteger(r.qty)||r.qty<0||r.qty>Number(b.remainingQty))
      throw new Error(`Check the remaining quantity for ${b.productName} (maximum ${Number(b.remainingQty)||0}).`);
    if(r.qty>0&&(r.temperatureC===null||r.temperatureC===''||!Number.isFinite(Number(r.temperatureC))||Number(r.temperatureC)<-50||Number(r.temperatureC)>200))
      throw new Error(`Enter the measured final display temperature for ${b.productName}.`);
    if(r.qty===0){
      const sellTime=String(r.sellOutTime||'');
      const dueTime=hm(mins(session.timeOutOven)+Number(cfg.holdingMinutes||240));
      if(!validTime(sellTime)||mins(sellTime)<mins(session.timeOutOven)||mins(sellTime)>mins(dueTime)||mins(sellTime)>mins(actualReadingTime))
        throw new Error(`Sell-out time for ${b.productName} must be between Time Out Oven and the four-hour deadline, and not after the actual check.`);
      if(at===isoDate(new Date())&&mins(sellTime)>mins(nowHM()))throw new Error('Sell-out time cannot be in the future.');
    }
    totalWaste+=r.qty;
  }
  if(totalWaste>0&&!disposalConfirmed)throw new Error('Confirm physical disposal of the listed expired items before saving.');
  const taskRef=doc(db,'dailyTasks',taskId),checkRef=doc(db,'hotFoodChecks',`hfc_final_session_${sessionId}`);
  const actorName=actor?.name||'Staff',result=await runTransaction(db,async tx=>{
    const taskSnap=await tx.get(taskRef),checkSnap=await tx.get(checkRef);
    const batchSnaps=await Promise.all(open.map(b=>tx.get(doc(db,'hotFoodBatches',b.id))));
    if(!taskSnap.exists()||['completed','cancelled','missed'].includes(taskSnap.data().status)||checkSnap.exists())
      throw new Error('This final check has already been submitted or moved. Refresh the list.');
    const latest=batchSnaps.map((snapshot,i)=>({id:open[i].id,snapshot}));
    const events=[];
    for(const item of latest){
      if(!item.snapshot.exists())throw new Error('The batch was removed. Refresh the list.');
      const b=item.snapshot.data(),r=readings.find(x=>x.batchId===item.id);
      if(b.status!=='expired_pending_check'||b.closeReason!=='expiry_final_check_pending'||r.qty>Number(b.remainingQty))
        throw new Error(`${b.productName}: the stock has changed. Refresh the final check.`);
      const waste=r.qty,previous=Number(b.remainingQty)||0;
      const patch={status:'closed',remainingQty:0,closedAt:serverTimestamp(),updatedAt:serverTimestamp(),
        finalCheckRequired:false,finalCheckQty:waste,finalCheckTemperatureC:waste>0?Number(r.temperatureC):null,
        finalCheckActualTime:actualReadingTime,finalCheckActualDate:at,
        finalCheckRecordedAt:serverTimestamp(),finalCheckedByUserId:actor?.id||'',finalCheckedByName:actorName,
        soldAfterLastCheckQty:Math.max(0,previous-waste),quantityWasted:(Number(b.quantityWasted)||0)+waste,
        closeReason:waste>0?'expiry_waste':'sold',disposalConfirmed:waste>0?true:null,
        finalExpiryWasteQty:waste};
      if(waste>0){patch.actualRemovalTime=actualReadingTime;patch.actualRemovalDate=at;}
      else{patch.sellOutTime=r.sellOutTime;patch.soldOutBetweenChecks=true;}
      tx.update(doc(db,'hotFoodBatches',item.id),patch);
      events.push({batchId:item.id,productId:b.productId,productName:b.productName,qty:waste,
        temperatureC:waste>0?Number(r.temperatureC):null,wasted:waste,previousRemainingQty:previous,
        soldSinceLast:Math.max(0,previous-waste),sellOutTime:waste===0?r.sellOutTime:null,disposalConfirmed:waste>0});
    }
    const due=hm(mins(session.timeOutOven)+Number(cfg.holdingMinutes||240));
    tx.set(checkRef,{date:session.date,scheduledDate:isoDate(deadline),scheduledTimes:[due],
      actualReadingTime,actualReadingDate:at,hotFoodSessionId:sessionId,isFourHourFinalCheck:true,
      readings:events,performedByUserId:actor?.id||'',performedByName:actorName,
      createdAt:serverTimestamp(),createdAtMs:Date.now()});
    tx.update(taskRef,{status:'completed',completedAt:serverTimestamp(),completedByUserId:actor?.id||'',
      completedByName:actorName,hotFoodExpiryResult:{actualWasteQty:totalWaste,
      actualReadingTime,disposalConfirmed:totalWaste>0,items:events},updatedAt:serverTimestamp()});
    tx.set(doc(db,'taskCompletionLedger',taskId),{taskId,date:taskSnap.data().date,status:'completed',
      completedAt:serverTimestamp(),completedByUserId:actor?.id||'',completedByName:actorName,updatedAt:serverTimestamp()});
    tx.set(doc(db,'hotFoodAudit',`session_final_${sessionId}`),{
      type:'session_final_check_recorded',details:{sessionId,scheduledDate:isoDate(deadline),scheduledTime:due,
        actualReadingTime,actualReadingDate:at,items:events,totalWaste,disposalConfirmed:totalWaste>0},
      actorUserId:actor?.id||'',actorName,createdAt:serverTimestamp(),createdAtMs:Date.now()});
    return {sessionId,totalWaste,events};
  });
  try{await reconcileHotFoodDay(session.date);}catch(error){console.warn('Session final check saved; refresh will retry',error);}
  return result;
}

// Fourth-hour staff check: the actual shelf count determines waste, never
// the previous (third-hour) count. Commit batch, task and audit atomically
// so retries or two devices cannot double-record anything.
export async function submitExpiryFinalCheck({taskId,batchId,actor,finalQty,temperatureC=null,actualReadingTime,sellOutTime=""}){
  if(!validTime(actualReadingTime))throw new Error('Enter a valid final reading time (HH:MM).');
  if(!Number.isInteger(finalQty)||finalQty<0)throw new Error('Enter the actual remaining quantity as a whole number (0 or more).');
  if(finalQty>0&&(temperatureC===null||temperatureC===''||!Number.isFinite(Number(temperatureC))||Number(temperatureC)<-50||Number(temperatureC)>200))
    throw new Error('Enter the final display temperature (−50°C to 200°C).');
  const item=await expiryContext(batchId);requireEntryWindow(item.date);
  const cfg=await getHotFoodConfig();
  const batchRef=doc(db,'hotFoodBatches',batchId),taskRef=doc(db,'dailyTasks',taskId),auditRef=doc(db,'hotFoodAudit',`final_check_${batchId}`),checkRef=doc(db,'hotFoodChecks',`hfc_final_${batchId}`);
  const now=new Date(),at=isoDate(now),actorName=actor?.name||'Staff';
  const outcome=await runTransaction(db,async tx=>{
    const batchSnap=await tx.get(batchRef),taskSnap=await tx.get(taskRef);
    if(!batchSnap.exists()||!taskSnap.exists())throw new Error('Final check no longer exists. Refresh the task list.');
    const b=batchSnap.data(),t=taskSnap.data();
    if(b.status!=='expired_pending_check'||b.closeReason!=='expiry_final_check_pending')throw new Error('This batch is no longer awaiting a final check. Refresh the task list.');
    if(t.status==='completed'||t.status==='cancelled')throw new Error('This final check has already been closed. Refresh the task list.');
    const expiry=deadlineAt(b.date,b.timeOutOven,Number(cfg.holdingMinutes||240));
    if(now.getTime()<expiry.getTime())throw new Error('The four-hour final check is not due yet. Follow the normal hourly checks until the deadline.');
    if(at===isoDate(expiry)&&mins(actualReadingTime)<mins(hm(mins(b.timeOutOven)+Number(cfg.holdingMinutes||240))))
      throw new Error('Final reading time cannot be before the four-hour deadline.');
    if(sellOutTime&&(!validTime(sellOutTime)||finalQty!==0||mins(sellOutTime)<mins(b.timeOutOven)||
      (at===b.date&&mins(sellOutTime)>mins(actualReadingTime))))throw new Error('Enter a valid sell-out time within the cooking and final-check period.');
    if(at===b.date&&mins(actualReadingTime)>mins(nowHM()))throw new Error('Actual reading time cannot be in the future.');
    const previous=Number(b.remainingQty)||0;
    if(finalQty>previous)throw new Error(`The final count (${finalQty}) exceeds the last recorded quantity (${previous}). Refresh or ask a manager to correct the stock record.`);
    const soldSinceLast=Math.max(0,previous-finalQty);
    const patch={status:'closed',remainingQty:0,finalCheckRequired:false,finalCheckQty:finalQty,
      finalCheckTemperatureC:finalQty===0?null:Number(temperatureC),finalCheckActualTime:actualReadingTime,
      finalCheckActualDate:at,finalCheckedByUserId:actor?.id||'',finalCheckedByName:actorName,
      soldAfterLastCheckQty:soldSinceLast,finalCheckRecordedAt:serverTimestamp(),closedAt:serverTimestamp(),updatedAt:serverTimestamp()};
    if(finalQty===0){
      patch.closeReason='sold';patch.sellOutTime=sellOutTime||'';patch.soldOutBetweenChecks=true;patch.soldOutConfirmedAt=actualReadingTime;patch.quantityWasted=Number(b.quantityWasted)||0;
      patch.disposalConfirmed=null;
      tx.update(taskRef,{status:'completed',completedAt:serverTimestamp(),completedByUserId:actor?.id||'',completedByName:actorName,
        hotFoodExpiryResult:{actualWasteQty:0,finalQty:0,actualReadingTime,sellOutTime:sellOutTime||''},updatedAt:serverTimestamp()});
      tx.set(doc(db,'taskCompletionLedger',taskId),{taskId,date:t.date,status:'completed',completedAt:serverTimestamp(),
        completedByUserId:actor?.id||'',completedByName:actorName,updatedAt:serverTimestamp()});
    }else{
      patch.closeReason='expiry_waste_pending_disposal';patch.quantityWasted=(Number(b.quantityWasted)||0)+finalQty;
      patch.finalExpiryWasteQty=finalQty;patch.disposalConfirmed=false;
      tx.update(taskRef,{taskName:`Confirm Expired Hot Food Disposal — ${b.productName}`,
        hotFoodFinalCheck:{finalQty,temperatureC:Number(temperatureC),actualReadingTime},updatedAt:serverTimestamp()});
    }
    tx.update(batchRef,patch);
    // Include the final reading in the existing Hot Holding Temperature Log.
    tx.set(checkRef,{date:b.date,scheduledTimes:[hm(mins(b.timeOutOven)+Number(cfg.holdingMinutes||240))],
      actualReadingTime,actualReadingDate:at,hotFoodSessionId:b.sessionId||'',isFourHourFinalCheck:true,
      readings:[{productId:b.productId,productName:b.productName,qty:finalQty,temperatureC:finalQty===0?null:Number(temperatureC),
        wasted:finalQty,failed:finalQty>0&&Number(temperatureC)<Number(cfg.holdingPassC||63),finalCheck:true}],
      performedByUserId:actor?.id||'',performedByName:actorName,createdAt:serverTimestamp(),createdAtMs:Date.now()});
    tx.set(auditRef,{type:'expiry_final_check_recorded',details:{batchId,productName:b.productName,
      previousRemainingQty:previous,actualFinalQty:finalQty,soldSinceLast,wasteRecorded:finalQty,
      finalTemperatureC:finalQty===0?null:Number(temperatureC),actualReadingTime,sellOutTime:finalQty===0?sellOutTime||'':'',deadline:hm(mins(b.timeOutOven)+Number(cfg.holdingMinutes||240)),
      disposalPending:finalQty>0},actorUserId:actor?.id||'',actorName,createdAt:serverTimestamp(),createdAtMs:Date.now()});
    return {soldOut:finalQty===0,wasted:finalQty,disposalPending:finalQty>0};
  });
  // Earlier paper-recorded hourly checks stay available until the 23:00 cutoff.
  try{await reconcileHotFoodDay((await expiryContext(batchId)).date);}
  catch(error){console.warn('Final check saved; background Hot Food refresh will retry',error);}
  return outcome;
}

// Disposal confirmation is a *separate* action AFTER the final check has
// already recorded the actual waste quantity; it never adds waste again.
export async function submitExpiry({taskId,batchId,actor,actualWasteQty,removalTime,sellOutTime='',earlyReason='',earlyComment=''}){
  const b=await expiryContext(batchId);
  requireEntryWindow(b.date);
  const pending=b.closeReason==='expiry_waste_pending_disposal'&&b.disposalConfirmed!==true;
  if(!pending&&await isHotFoodWeekLocked(b.date))throw new Error('This compliance week has been signed off. Ask a Manager to reopen the week.');
  const waste=Number(actualWasteQty),expected=Math.max(0,Number(b.remainingQty)||0);
  if(!Number.isInteger(waste)||waste<0)throw new Error('Enter a valid whole waste quantity.');
  const previouslyRecorded=Number(b.finalExpiryWasteQty??b.autoExpiryWasteQty??0);
  if(pending&&waste!==previouslyRecorded)throw new Error('The final check already recorded the waste quantity. Confirm the same amount and physical disposal.');
  if(!validTime(removalTime))throw new Error('Enter a valid disposal/removal time (HH:MM).');
  if(!pending&&mins(removalTime)<mins(b.timeOutOven))throw new Error('Removal/waste time cannot be before Time Out Oven.');
  if(b.date===isoDate(new Date())&&mins(removalTime)>mins(nowHM()))throw new Error('Removal/waste time cannot be later than the submission time.');
  const cfg=await getHotFoodConfig(), expiryAt=mins(b.timeOutOven)+Number(cfg.holdingMinutes||240), early=!pending&&mins(removalTime)<expiryAt;
  if(early&&!earlyReason)throw new Error('Select a reason for early removal.');
  if(early&&earlyReason==='other'&&!String(earlyComment||'').trim())throw new Error('Add a short comment for Other early-removal reason.');
  const patch={remainingQty:0,status:'closed',closedAt:serverTimestamp(),actualRemovalTime:removalTime,actualRemovalDate:isoDate(new Date()),earlyRemoval:early,earlyRemovalReason:early?earlyReason:'',earlyRemovalComment:early?String(earlyComment||'').trim():'',updatedAt:serverTimestamp()};
  if(waste>0){patch.closeReason=early?'early_waste':'expiry_waste';patch.disposalConfirmed=true;patch.quantityWasted=(+b.quantityWasted||0)+(pending?0:waste);if(waste>expected&&!pending)patch.stockDiscrepancyQty=waste-expected;}
  else{patch.closeReason='sold';patch.sellOutTime=sellOutTime||removalTime;}
  if(pending){
    // Atomic completion prevents a second device from reconfirming disposal.
    await runTransaction(db,async tx=>{
      const current=await tx.get(doc(db,'hotFoodBatches',batchId));
      if(!current.exists()||current.data().closeReason!=='expiry_waste_pending_disposal'||current.data().disposalConfirmed===true)
        throw new Error('Disposal already confirmed or the record has changed. Refresh.');
      const task=await tx.get(doc(db,'dailyTasks',taskId));
      if(!task.exists()||task.data().status==='completed')throw new Error('This disposal task is already completed.');
      tx.update(doc(db,'hotFoodBatches',batchId),patch);
      tx.update(doc(db,'dailyTasks',taskId),{status:'completed',completedAt:serverTimestamp(),completedByUserId:actor?.id||'',completedByName:actor?.name||'Staff',
        hotFoodExpiryResult:{actualWasteQty:waste,removalTime},updatedAt:serverTimestamp()});
      tx.set(doc(db,'taskCompletionLedger',taskId),{taskId,date:task.data().date,status:'completed',completedAt:serverTimestamp(),
        completedByUserId:actor?.id||'',completedByName:actor?.name||'Staff',updatedAt:serverTimestamp()});
      tx.set(doc(db,'hotFoodAudit',`disposal_${batchId}`),{type:'expiry_disposal_confirmed',
        details:{batchId,productName:b.productName,quantity:waste,removalTime},actorUserId:actor?.id||'',actorName:actor?.name||'Staff',createdAt:serverTimestamp(),createdAtMs:Date.now()});
    });
  }else{
    // Compatible with pre-existing manual early-removal records.
    await updateDoc(doc(db,'hotFoodBatches',batchId),patch);
    await completeTask(taskId,actor,{hotFoodExpiryResult:{actualWasteQty:waste,removalTime}});
    await addHotFoodAudit('expiry_completed',{batchId,productName:b.productName,expectedRemaining:b.remainingQty,actualWasteQty:waste,
      stockDiscrepancyQty:patch.stockDiscrepancyQty||0,removalTime,sellOutTime:patch.sellOutTime||'',earlyRemoval:patch.earlyRemoval,
      earlyRemovalReason:patch.earlyRemovalReason||'',earlyRemovalComment:patch.earlyRemovalComment||''},actor);
  }
  if(!(await getActiveBatches(b.date)).length)await cancelFutureTemperatureTasks(b.date,removalTime);
  return patch;
}

export async function canStartHotFood(date){
  const cfg=await getHotFoodConfig();
  // Additional batches may be started at any time on the current day,
  // including when another batch is already holding.
  return Boolean(cfg.enabled&&date===isoDate(new Date())&&!cutoffElapsed(date));
}
