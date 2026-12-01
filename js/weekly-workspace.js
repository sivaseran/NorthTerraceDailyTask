/* North Terrace V4.4 — desktop-first unified schedule workspace.
   No changes to the General View layout or other manager tabs. */
import {
  WEEK_DAYS,weekStartISO,addDaysISO,todayISO,dateOnlyMaxISO,isDateOnlyAllowed,dayKey,slotForClock,SLOT_DEFS,slotLabelForDate,
  getWeeklyTemplate,getSetupTasksForDate,getStaffAvailability,getTasksForDate,ensureTasksForDate,
  getSavedWeekdayAssignmentSnapshots,sundayEveningRotatorForDate,isSundayEveningRotationTime,
  ruleForDate,getTaskLifecycleRules,isLifecycleInactive,saveDayTaskEdit,
  saveBulkDayEdits,saveBulkRecurringEdits,previewRecurringExceptions,previewScheduleExceptions,saveMixedScheduleEdits,getSundayRotationConfig,
  saveLifecycleAction,cancelTaskToday,createWeeklyMultiDayTask
} from './store.js';
import {getHotFoodConfig} from './hot-food-store.js';
import {getCleaningConfig,projectCleaningSchedule,getComplianceConfig,COMPLIANCE_STANDARD,ensureSpecialTasksForDate,updateComplianceRecurringRule,previewComplianceRecurringExceptions} from './special-tasks.js';
import {ensureHotFoodDay} from './hot-food-engine.js';
import {escapeHtml,showToast,confirmAction,setButtonLoading,runActionOnce} from './ui.js';
import {reportCategoryForTask} from './task-category.js';
import {exceptionReviewHTML,setupExceptionReview,reviewChangeRows,FIELD_NAMES} from './exception-review.js';
const $=s=>document.querySelector(s),clean=s=>escapeHtml(String(s??''));
const HHMM=/^([01]\d|2[0-3]):[0-5]\d$/;
const categories=['Daily Operations','Cleaning','Daily Safety','Weekly Safety','Temperature Log','SFBB','Hot Food'];
const slots=SLOT_DEFS.map(s=>({value:s.id,label:s.label}));
const field=(root,name)=>root.querySelector(`[name="${name}"]`);
const optionHTML=(choices,selected)=>choices.map(x=>`<option value="${clean(x.value)}" ${x.value===selected?'selected':''}>${clean(x.label)}</option>`).join('');
const nextWeekday=(from,day)=>addDaysISO(from,(WEEK_DAYS.indexOf(day)-WEEK_DAYS.indexOf(dayKey(from))+7)%7);
const minutes=t=>HHMM.test(String(t))?Number(t.slice(0,2))*60+Number(t.slice(3)):null;
const splitShift=s=>String(s||'').split(',').map(x=>x.match(/(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})/)).filter(Boolean).map(m=>[Number(m[1])*60+Number(m[2]),Number(m[3])*60+Number(m[4])]);
// Review is READ-ONLY. A slow/offline Firestore read must never trap the editor
// behind a permanent spinner or accidentally proceed without checking exceptions.
const REVIEW_READ_LIMIT_MS=12000;
function reviewRead(promise,label){
  let timer;
  return Promise.race([
    promise,
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${label} took too long. Check Firebase connectivity and try Review & Save again. Nothing was saved.`)),REVIEW_READ_LIMIT_MS);})
  ]).finally(()=>clearTimeout(timer));
}


export function initUnifiedScheduleWorkspace({getDate,getPeople,refreshDay,user}){
  let view='day',anchor=weekStartISO(todayISO()),templates=[],weekRows=[],lifecycle=new Map(),selected=new Set(),bulk=false,cleaningConfig=null,complianceConfig=null,hotFoodConfig=null,sundayConfig=null,storedOwners=new Map(),ownerLookupFailed=false;
  const pending=new Map();
  let weekFilter='',loadSequence=0;
  const dayPane=$('#ntDayWorkspace'),weekPane=$('#ntWeeklyWorkspace');
  const week=()=>weekStartISO(anchor),dateOf=d=>addDaysISO(week(),WEEK_DAYS.indexOf(d));
  const people=()=>getPeople().filter(p=>p.active!==false&&(p.role==='staff'||p.role==='assignee'));
  const staffOptions=value=>optionHTML([{value:'',label:'Unassigned'},...people().map(p=>({value:p.id,label:p.name||p.id}))],value);
  const staffName=id=>getPeople().find(x=>x.id===id)?.name||'Unassigned';
  // Resolve current names by stable user ID for future/unfinished work only.
  // Never infer that two differently named user IDs refer to the same person.
  // Completed and historical dates keep their recorded assignment label.
  function displayStaffName(id,savedName='',date='',status=''){
    const person=id?getPeople().find(p=>p.id===id):null;
    if(status==='completed'||(date&&date<todayISO()))return savedName||person?.name||'Unassigned';
    return person?.name||savedName||'Unassigned';
  }
  // A projected week can have no dailyTasks snapshots yet. Project the real
  // recurring assignee from its saved weekday rule, not from today's rota.
  function projectedOperationsAssignee(rule,date,templateId){
    if(!rule)return 'Not assigned yet';
    if(isSundayEveningRotationTime(date,rule.sourceTime||'',sundayConfig,templateId)&&!rule.rotationAssignmentOverride){
      const id=sundayEveningRotatorForDate(date,sundayConfig);
      return id?staffName(id):'Not assigned yet';
    }
    if(rule.assigneeId)return staffName(rule.assigneeId);
    const key=String(rule.assigneeKey||'');
    if(key.startsWith('staffId:')){
      const staffId=key.slice('staffId:'.length);
      return getPeople().find(p=>p.role==='staff'&&String(p.staffId||'')===staffId)?.name||'Not assigned yet';
    }
    if(key.startsWith('person:')){
      const wanted=key.slice('person:'.length).toLowerCase().replace(/^parth$/,'parthy');
      return getPeople().find(p=>String(p.name||'').toLowerCase()===wanted)?.name||'Not assigned yet';
    }
    return 'Not assigned yet';
  }
  function ownerForCompliance(key,day){
    const stable=String(key).replace(/[^a-zA-Z0-9_-]/g,'_');
    return storedOwners.get(`complianceAssignee_${stable}_${day}`)||null;
  }
  function storedStaffName(id,fallback=''){
    if(id)return getPeople().find(p=>p.id===id)?.name||fallback||'Unassigned';
    return ownerLookupFailed?'Assignment unavailable':'Not assigned yet';
  }

  async function setView(which){
    view=which;dayPane.hidden=which!=='day';weekPane.hidden=which!=='week';
    $('#ntDayTab').classList.toggle('active',which==='day');$('#ntWeekTab').classList.toggle('active',which==='week');
    $('#ntDayTab').setAttribute('aria-pressed',String(which==='day'));$('#ntWeekTab').setAttribute('aria-pressed',String(which==='week'));
    if(which==='week')await loadWeek();
  }
  $('#ntDayTab').onclick=()=>setView('day');$('#ntWeekTab').onclick=()=>setView('week');
  $('#ntWeekPrev').onclick=()=>{anchor=addDaysISO(week(),-7);loadWeek();};
  $('#ntWeekNext').onclick=()=>{anchor=addDaysISO(week(),7);loadWeek();};
  $('#ntWeekToday').onclick=()=>{anchor=weekStartISO(todayISO());loadWeek();};
  $('#ntWeekReload').onclick=loadWeek;
  $('#ntWeekDate').onchange=e=>{if(e.target.value){anchor=weekStartISO(e.target.value);loadWeek();}};
  $('#ntWeekFilter').oninput=e=>{weekFilter=e.target.value.toLowerCase().trim();renderWeek();};
  window.addEventListener('beforeunload',event=>{if(pending.size){event.preventDefault();event.returnValue='';}});
  $('#ntWeekCreate').onclick=()=>{if(!document.querySelector('.nt-edit-overlay'))openWeeklyCreator();};
  $('#ntBulkToggle').onclick=()=>{bulk=!bulk;selected.clear();$('#ntBulkControl').hidden=!bulk;$('#ntBulkToggle').textContent=bulk?'Exit Bulk Edit':'▢ Bulk Edit';$('#ntBulkReviewPanel').hidden=true;renderWeek();};
  $('#ntBulkField').onchange=drawBulkValue;
  $('#ntBulkAddField').onclick=addBulkField;
  $('#ntBulkScope').onchange=()=>$('#ntBulkEffective').closest('label').hidden=$('#ntBulkScope').value==='once';
  $('#ntBulkEffective').value=todayISO();drawBulkValue();$('#ntBulkReview').onclick=()=>runActionOnce($('#ntBulkReview'),reviewBulk);
  async function loadWeek(){
    const currentLoad=++loadSequence;
    $('#ntWeekRows').innerHTML='<tr><td colspan="8">Loading weekly schedule…</td></tr>';
    selected.clear();$('#ntBulkReviewPanel').hidden=true;
    try{
      const wrapper=$('#ntWeeklyWorkspace .nt-matrix-wrap'),scrollX=wrapper?.scrollLeft||0,scrollY=wrapper?.scrollTop||0;
      const [all,rows,cfg,rules,cleanCfg,compCfg,sunCfg]=await Promise.all([
        getWeeklyTemplate(),Promise.all(WEEK_DAYS.map(d=>getSetupTasksForDate(dateOf(d)))),getHotFoodConfig(),getTaskLifecycleRules(),getCleaningConfig(),getComplianceConfig(),getSundayRotationConfig()
      ]);
      if(currentLoad!==loadSequence)return;
      cleaningConfig=cleanCfg;complianceConfig=compCfg;hotFoodConfig=cfg;sundayConfig=sunCfg;
      templates=all.filter(t=>!(cfg.enabled&&/^Check hot food temperature\s+\d{1,2}:\d{2}$/i.test(t.taskName||'')));
      // Read existing stable ownership (not staff availability) for modules
      // whose occurrences have not been generated yet. This lookup is read-only.
      const complianceRules=[
        ...COMPLIANCE_STANDARD.map(x=>({key:x.key,days:x.key==='weekly'?[compCfg.weeklyDay||'Wed']:WEEK_DAYS})),
        ...(compCfg.customTasks||[]).filter(x=>x.active!==false).map(x=>({key:'custom_'+x.id,days:x.days||[]}))
      ];
      const ownerIds=[...new Set(complianceRules.flatMap(rule=>rule.days.map(d=>`complianceAssignee_${String(rule.key).replace(/[^a-zA-Z0-9_-]/g,'_')}_${d}`)))];
      if(cfg.enabled)ownerIds.push(...WEEK_DAYS.slice(0,5).map(d=>`hotFoodCookingAssignee_${d}`));
      try{storedOwners=await getSavedWeekdayAssignmentSnapshots(ownerIds);ownerLookupFailed=false;}
      catch(err){
        // A future-view read must not block the editor or create a new owner.
        // Existing daily records, config overrides and normal templates remain visible.
        storedOwners=new Map();ownerLookupFailed=true;console.warn('Saved weekday owners unavailable',err);
      }
      if(currentLoad!==loadSequence)return;
      weekRows=rows;lifecycle=rules;$('#ntWeekDate').value=week();renderWeek();if(wrapper){wrapper.scrollLeft=scrollX;wrapper.scrollTop=scrollY;}
    }catch(error){$('#ntWeekRows').innerHTML=`<tr><td colspan="8">${clean(error.message||'Schedule could not load.')}</td></tr>`;}
  }
  function lifecycleLabel(events,date){
    let current='';
    for(const e of [...(events||[])].filter(x=>x.date<=date&&(x.type!=='pause'||!x.until||date<=x.until)).sort((a,b)=>a.date.localeCompare(b.date)||String(a.key||'').localeCompare(String(b.key||'')))){
      if(e.type==='pause')current='Paused';
      else if(e.type==='end')current='Ended';
      else if(['resume','restart'].includes(e.type))current='';
    }
    return current;
  }
  function renderWeek(){
    $('#ntWeekHead').innerHTML=`<tr><th>Task · Category</th>${WEEK_DAYS.map(d=>`<th>${d}<br><small>${dateOf(d).slice(5)}</small></th>`).join('')}</tr>`;
    const sorted=templates.map(t=>{
      const entries=WEEK_DAYS.map((day,i)=>{
        const date=dateOf(day),rule=ruleForDate(t,date),active=Boolean(rule&&rule.active!==false&&!isLifecycleInactive(lifecycle.get(t.id)||[],date));
        const row=weekRows[i]?.find(r=>r.templateTaskId===t.id&&r.status!=='cancelled');
        return {day,date,rule,active,row};
      });
      return {t,entries,sort:entries.filter(e=>e.active).map(e=>e.rule.sourceTime||'99:99').sort()[0]||'99:99'};
    }).filter(x=>!weekFilter||(x.t.taskName+' '+(x.t.reportCategory||'')).toLowerCase().includes(weekFilter)).sort((a,b)=>a.sort.localeCompare(b.sort)||a.t.taskName.localeCompare(b.t.taskName));
    $('#ntWeekRows').innerHTML=sorted.map(({t,entries})=>`<tr>
      <th><b>${clean(entries.find(e=>e.rule?.taskName)?.rule?.taskName||t.taskName)}</b><small>${clean(t.reportCategory||reportCategoryForTask(t))}</small><div class="nt-weekday-dots">${entries.map(e=>`<span class="${e.active?'on':''}">${e.day}</span>`).join('')}</div></th>
      ${entries.map(e=>{
        const key=t.id+'|'+e.day,selectedClass=selected.has(key)?'selected':'',time=e.row?.sourceTime??e.rule?.sourceTime??'';
        const queued=[...pending.values()].filter(p=>p.templateTaskId===t.id&&(p.day===e.day||p.scope==='rename'&&p.effectiveFrom<=e.date||p.scope==='lifecycle'&&p.date<=e.date));
        const futureQueued=queued.filter(p=>p.scope==='future'&&p.day===e.day&&p.effectiveFrom<=e.date).at(-1);
        const proposed=futureQueued?.changes||{},queuedStaff=proposed.assignedTo!==undefined?staffName(proposed.assignedTo):null,queuedTime=proposed.sourceTime||time;
        const assigned=e.row?.assignedTo?getPeople().find(p=>p.id===e.row.assignedTo):null;
        const shownName=e.row?.status==='completed'
          ?(e.row.assignedName||assigned?.name||'Unassigned')
          :(queuedStaff||assigned?.name||e.row?.assignedName||projectedOperationsAssignee(e.rule,e.date,t.id));
        const inactive=isLifecycleInactive(lifecycle.get(t.id)||[],e.date);
        const status=inactive?(lifecycleLabel(lifecycle.get(t.id),e.date)||'Inactive'):e.rule?.active===false?'Weekday removed':'Not scheduled';
        const display=e.active?`<b>${clean(shownName)}</b><small>${clean(slotLabelForDate(proposed.slotId||e.row?.slotId||e.rule.slotId||slotForClock(queuedTime,e.date),e.date))}</small><small>${clean(queuedTime)}</small>`:`<b>${clean(status)}</b><small>${e.rule?'Use More Actions to restart':'Click to schedule'}</small>`;
        return `<td><button type="button" class="nt-week-cell ${e.active?'':'empty'} ${selectedClass} ${queued.length?'nt-queued-cell':''}" data-template="${clean(t.id)}" data-day="${e.day}" ${e.date<todayISO()?'disabled title="Past dates are read only"':''}>${display}${queued.length?'<small class="nt-queued-label">● Unsaved</small>':''}</button></td>`;
      }).join('')}</tr>`).join('')||'<tr><td colspan="8">No recurring tasks configured.</td></tr>';
    renderSpecialRows();
    $('#ntBulkCount').textContent=selected.size+' selected';
    renderPending();
  }
  // Dedicated module tasks are presented as a holistic weekly overview.
  // Cleaning has one row across the week even if multiple area rules apply.
  // Hot Food hourly checks remain a single informational row and are never
  // mistaken for fixed recurring tasks.
  function renderSpecialRows(){
    if(cleaningConfig){
      const all=[];for(let i=0;i<7;i++)all.push(...projectCleaningSchedule(cleaningConfig,dateOf(WEEK_DAYS[i]),dateOf(WEEK_DAYS[i]),getPeople(),weekRows[i]||[]));
      $('#ntWeekRows').insertAdjacentHTML('beforeend',`<tr><th><b>Cleaning Rotation</b><small>Staff & rotation managed in Cleaning Rotation</small></th>${WEEK_DAYS.map(d=>{const cells=all.filter(x=>x.date===dateOf(d));return `<td>${cells.length?cells.map(x=>`<button class="nt-week-cell" type="button" data-special="cleaning" data-date="${x.date}" data-rule="${clean(x.ruleId)}" ${x.date<todayISO()?'disabled':''}><b>${clean(displayStaffName(x.assignedTo,x.assignedName,x.date,x.status))}</b><small>${clean(slotLabelForDate(x.slotId,x.date))}</small><small>${clean(x.sourceTime)}</small></button>`).join(''):'<span class="nt-readonly">—</span>'}</td>`}).join('')}</tr>`);
    }
    if(complianceConfig?.enabled!==false){
      const custom=(complianceConfig.customTasks||[]).filter(x=>x.active!==false).map(x=>({key:'custom_'+x.id,name:x.name,days:x.days||[],time:x.time||'09:00'}));
      const regular=COMPLIANCE_STANDARD.map(x=>({key:x.key,name:complianceConfig.taskNames?.[x.key]||x.name,days:x.key==='weekly'?[complianceConfig.weeklyDay||'Wed']:WEEK_DAYS,time:complianceConfig.scheduleOverrides?.[x.key]?.Mon?.time||''}));
      for(const type of [...regular,...custom]){
        $('#ntWeekRows').insertAdjacentHTML('beforeend',`<tr><th><b>${clean(type.name)}</b><small>Compliance Checks · name locked</small></th>${WEEK_DAYS.map((day,i)=>{const date=dateOf(day),active=type.days.includes(day),record=(weekRows[i]||[]).find(x=>x.specialType==='compliance'&&x.complianceRuleId===type.key);
          if(!active)return '<td><div class="nt-week-cell empty">—</div></td>';
          const owner=ownerForCompliance(type.key,day),candidate=complianceConfig.scheduleOverrides?.[type.key]?.[day]||{};
          const override=String(candidate.effectiveFrom||'0000-01-01')<=date?candidate:{};
          const id=override.staffId??owner?.staffId??'';
          const person=record?displayStaffName(record.assignedTo||id,record.assignedName||owner?.staffName||'',date,record.status):storedStaffName(id,owner?.staffName||'');
          const time=record?.sourceTime||override.time||owner?.initialTime||type.time||'';
          const slot=record?.slotId||override.slotId||(time?slotForClock(time,date):'');
          return `<td><button class="nt-week-cell" type="button" data-special="compliance" data-date="${date}" data-rule="${clean(type.key)}" ${date<todayISO()?'disabled':''}><b>${clean(person)}</b><small>${clean(slot?slotLabelForDate(slot,date):'Time not assigned')}</small><small>${clean(time||'—')}</small></button></td>`;}).join('')}</tr>`);
      }
    }
    if(hotFoodConfig?.enabled){
      $('#ntWeekRows').insertAdjacentHTML('beforeend',`<tr><th><b>Initial Cooking</b><small>Hot Food · Weekday ${clean(hotFoodConfig.initialCookingTime||'06:00')}</small></th>${WEEK_DAYS.map((d,i)=>{const date=dateOf(d),dow=i+1,record=(weekRows[i]||[]).find(x=>x.hotFoodType==='cooking_initial');
        const owner=storedOwners.get(`hotFoodCookingAssignee_${d}`),explicit=hotFoodConfig.initialCookingStaffByDay?.[d]||'';
        const staffId=explicit||owner?.staffId||'';
        const name=record?displayStaffName(record.assignedTo||staffId,record.assignedName||owner?.staffName||'',date,record.status):storedStaffName(staffId,owner?.staffName||'');
        const time=record?.sourceTime||hotFoodConfig.initialCookingTime||'06:00';
        return `<td>${dow<=5?`<button class="nt-week-cell" data-special="hotfood" data-date="${date}" ${date<todayISO()?'disabled':''}><b>${clean(name)}</b><small>${clean(slotLabelForDate(record?.slotId||slotForClock(time,date),date))}</small><small>${clean(time)}</small></button>`:'<div class="nt-week-cell empty">Manual start</div>'}</td>`}).join('')}</tr>`);
      $('#ntWeekRows').insertAdjacentHTML('beforeend',`<tr><th><b>Hot Food Hourly Display Checks</b><small>Automatically generated per batch · not fixed tasks</small></th>${WEEK_DAYS.map((day,i)=>{const d=dateOf(day),checks=(weekRows[i]||[]).filter(t=>t.hotFood&&t.hotFoodType==='temperature_check');return `<td><button type="button" class="nt-week-cell ${checks.length?'':'empty'}" data-hotgroup-date="${d}"><b>${checks.length?checks.length+' checks':'Automatic'}</b><small>${checks.length?checks.map(t=>t.sourceTime||'').filter(Boolean).sort().join(', '):'Display start + hourly'}</small><small>View details</small></button></td>`;}).join('')}</tr>`);
    }
  }
  $('#ntWeekRows').addEventListener('click',async e=>{
    const button=e.target.closest('button[data-hotgroup-date]');if(!button)return;
    return runActionOnce(button, async()=>{
    const date=button.dataset.hotgroupDate;
    try{
      if(date===todayISO())await ensureHotFoodDay(date);
      const rows=(await getTasksForDate(date,{ensure:false})).filter(t=>t.hotFood===true&&t.hotFoodType==='temperature_check');
      const groups=new Map();for(const row of rows){const key=row.hotFoodSessionId||'Unknown batch';if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);}
      dialog('Hot Food Hourly Display Checks',`${date} · Automatic batch-based tasks`,`
        <section class="nt-editor-section"><p class="nt-editor-note">Checks are generated from each batch's confirmed cooking completion/display start time. Temperatures are entered by staff through Hot Food, not in this recurring editor.</p>
        ${groups.size?[...groups].map(([id,tasks])=>`<div class="nt-editor-warning"><b>Batch ${clean(id)}</b><div>${tasks.sort((a,b)=>String(a.sourceTime).localeCompare(String(b.sourceTime))).map(t=>`<div>${clean(t.sourceTime||'')} · ${clean(t.assignedName||'Unassigned')} · ${clean(t.status||'Pending')}</div>`).join('')}</div></div>`).join(''):'<p>No batch has created hourly checks for this date yet. The first check will be one hour after the recorded display start, then hourly while stock remains, before the four-hour deadline.</p>'}
        </section><div class="nt-editor-actions"><button type="button" class="btn secondary" data-close>Close</button></div>`);
    }catch(err){showToast(err.message||'Could not load hourly checks.','error');}
    });
  });
  $('#ntWeekRows').addEventListener('click',async e=>{
    const b=e.target.closest('button[data-special]');if(!b)return;
    return runActionOnce(b,async()=>{
    const date=b.dataset.date,day=dayKey(date),type=b.dataset.special;
    try{
      if(type==='hotfood')await ensureHotFoodDay(date);else await ensureSpecialTasksForDate(date);
      const rows=await getTasksForDate(date,{ensure:false});
      const record=rows.find(x=>type==='cleaning'?x.specialType==='cleaning'&&x.cleaningRuleId===b.dataset.rule:type==='compliance'?x.specialType==='compliance'&&x.complianceRuleId===b.dataset.rule:x.hotFoodType==='cooking_initial');
      if(!record)return showToast('No task can be opened for this date. Check the source module configuration and rota.','warning');
      await openEditor(null,date,day,record);
    }catch(err){showToast(err.message||'Could not open special task','error');}
    });
  });
  $('#ntWeekRows').addEventListener('click',async event=>{
    const btn=event.target.closest('button[data-template]');if(!btn)return;
    const id=btn.dataset.template,day=btn.dataset.day,date=dateOf(day),tpl=templates.find(t=>t.id===id);if(!tpl)return;
    if(bulk){const planned=ruleForDate(tpl,date);if(!planned||planned.active===false||isLifecycleInactive(lifecycle.get(id)||[],date))return showToast('Select scheduled cells only. Open an unscheduled cell individually to add or restart it.','warning');const key=id+'|'+day;if(selected.has(key))selected.delete(key);else selected.add(key);$('#ntBulkReviewPanel').hidden=true;renderWeek();return;}
    await runActionOnce(btn,()=>openEditor(tpl,date,day,(weekRows[WEEK_DAYS.indexOf(day)]||[]).find(x=>x.templateTaskId===id&&x.status!=='cancelled')));
  });
  // Click the existing Day Editor row to open the shared compact modal.
  $('#managerSlots').addEventListener('click',e=>{
    const btn=e.target.closest('.open-row-edit');if(!btn)return;
    e.preventDefault();e.stopPropagation();
    const row=btn.closest('[data-id]');if(!row)return;
    runActionOnce(btn,async()=>{
      const date=getDate(),snap=(await getTasksForDate(date,{ensure:false})).find(x=>x.id===row.dataset.id);
      if(!snap)throw new Error('Task changed. Refresh the day.');
      const tpl=snap.templateTaskId?(await getWeeklyTemplate()).find(t=>t.id===snap.templateTaskId):null;
      await openEditor(tpl,date,dayKey(date),snap);
    }).catch(error=>showToast(error.message||'Could not open editor','error'));
  },true);
  function dialog(title,subtitle,html){
    const outer=document.createElement('div');outer.className='nt-edit-overlay';
    outer.innerHTML=`<section class="nt-edit-dialog" role="dialog" aria-modal="true" aria-label="${clean(title)}"><h2>${clean(title)}</h2><p class="nt-dialog-sub">${clean(subtitle)}</p>${html}<div class="nt-editor-error" role="alert"></div></section>`;
    document.body.append(outer);outer.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>{if(outer.dataset.saving!=='true')outer.remove();});outer.onclick=e=>{if(e.target===outer&&outer.dataset.saving!=='true')outer.remove();};return outer;
  }
  const error=(outer,message)=>outer.querySelector('.nt-editor-error').textContent=message;
  const changeValues=outer=>{const form=outer.querySelector('.nt-editor-form');return {
    taskName:field(form,'taskName').value.trim(),sourceTime:field(form,'sourceTime').value,slotId:field(form,'slotId').value,
    assignedTo:field(form,'assignedTo').value,effortMinutes:field(form,'effortMinutes').value===''?null:Number(field(form,'effortMinutes').value),
    reportCategory:field(form,'reportCategory').value,photoRequired:field(form,'photoRequired').checked
  };};
  async function availabilityWarnings(date,c,excludeId=''){
    const result=[];if(c.sourceTime&&slotForClock(c.sourceTime,date)!==c.slotId)result.push('Time is outside selected time slot.');
    if(!c.assignedTo)return result;
    try{
      const [av,rows]=await reviewRead(Promise.all([getStaffAvailability(),getTasksForDate(date,{ensure:false})]),'Availability check');
      const periods=splitShift(av?.week?.[c.assignedTo]?.[dayKey(date).toLowerCase()]);
      if(!periods.some(([a,b])=>minutes(c.sourceTime)>=a&&minutes(c.sourceTime)<b))result.push('Assigned person is outside their recorded shift.');
      const effort=rows.filter(r=>r.id!==excludeId&&r.assignedTo===c.assignedTo&&r.slotId===c.slotId&&r.status!=='cancelled').reduce((sum,r)=>sum+(Number(r.effortMinutes)||0),0)+(Number(c.effortMinutes)||0);
      const capacity=periods.reduce((sum,[a,b])=>{const slot=SLOT_DEFS.find(s=>s.id===c.slotId);const start=minutes(slot?.start||''),end=minutes(slot?.end||'');return sum+(start===null||end===null?0:Math.max(0,Math.min(end,b)-Math.max(start,a)));},0);
      if(effort>capacity)result.push(`Assigned effort ${effort} minutes exceeds recorded available time ${capacity} minutes.`);
    }catch{result.push('Availability check unavailable. Assignment can still be saved.');}
    return result;
  }
  async function openEditor(tpl,date,day,row=null){
    if(document.querySelector('.nt-edit-overlay'))return;
    if(date<todayISO())return showToast('Historical tasks cannot be edited.','warning');
    const rule=tpl?ruleForDate(tpl,date):null;
    const name=row?.taskName||rule?.taskName||tpl?.taskName||'New task',time=row?.sourceTime||rule?.sourceTime||'09:00';
    const slot=row?.slotId||rule?.slotId||slotForClock(time,date),effort=row?.effortMinutes??rule?.effortMinutes??'',who=row?.assignedTo??rule?.assigneeId??'';
    const photo=row?.photoRequired??rule?.photoRequired??tpl?.photoRequired??false;
    const category=row?.reportCategory||rule?.reportCategory||tpl?.reportCategory||reportCategoryForTask(tpl||row||{});
    const special=row?.specialType|| (row?.hotFood?'hotfood':'');
    const locked=Boolean(special);const cleaning=special==='cleaning',cooking=special==='hotfood';
    const dots=tpl?WEEK_DAYS.map(d=>`${ruleForDate(tpl,nextWeekday(todayISO(),d))?.active?'●':'○'} ${d}`).join('  '):'Date Only';
    const outer=dialog('Edit Task',`${day} ${date} · ${row?.status||'Recurring schedule'}`,`
      <form class="nt-editor-form" onsubmit="return false">
      <label class="nt-wide">Task name<input name="taskName" value="${clean(name)}" ${locked?'readonly title="Name is managed in its source module"':''} required></label>
      <label>Scheduled time<input name="sourceTime" type="time" value="${clean(time)}" required></label>
      <label>Time slot<select name="slotId">${optionHTML(slots,slot)}</select></label>
      <label>Assigned staff<select name="assignedTo" ${cleaning?'disabled title="Managed in Cleaning Rotation"':''}>${staffOptions(who)}</select></label>
      <label>Effort minutes<input name="effortMinutes" type="number" min="1" step="1" value="${clean(effort)}"></label>
      <label>Category<select name="reportCategory" ${locked?'disabled':''}>${optionHTML([...new Set([...categories,category])].map(x=>({value:x,label:x})),category)}</select></label>
      <label class="nt-check-photo">Photo required<input name="photoRequired" type="checkbox" ${locked?'disabled':''} ${photo?'checked':''}></label>
      </form><p class="nt-editor-note">Weekdays: ${clean(dots)}</p>
      <section class="nt-editor-section"><h3>Save scope</h3><select id="ntEditScope"><option value="once">This date only</option>${tpl||special==='compliance'?'<option value="future">Every '+clean(day)+' from effective date</option>':''}</select>
      <label id="ntEditEffectiveLabel" hidden>Effective date<input id="ntEditEffective" type="date" value="${date}" min="${todayISO()}"></label></section>
      <div id="ntEditConflicts" hidden></div>
      <div class="nt-editor-actions"><button type="button" class="btn secondary" data-close>Close</button>
      <button type="button" class="btn secondary" id="ntMoreActions">More Actions</button><button type="button" class="btn" id="ntSaveEdit">Review & Save</button></div>`);
    if(locked)outer.querySelector('.nt-editor-note').textContent=(cleaning?'Cleaning assignments and permanent settings':'Task definitions and permanent settings')+' are managed in their source module. Changes here affect a selected date'+(special==='compliance'?' or future recurring compliance occurrences.':'.');
    const scope=outer.querySelector('#ntEditScope');
    if(!isDateOnlyAllowed(date)){
      const single=scope.querySelector('option[value="once"]');
      if(single){single.disabled=true;single.textContent='This date only (maximum 90 days ahead)';}
      scope.value='future';
      outer.querySelector('.nt-editor-note').textContent+=' Date Only changes are available only until '+dateOnlyMaxISO()+'.';
    }
    if(tpl&&!row){scope.value='future';outer.querySelector('#ntEditEffectiveLabel').hidden=false;}
    scope.onchange=()=>outer.querySelector('#ntEditEffectiveLabel').hidden=scope.value!=='future';
    outer.querySelector('#ntEditEffectiveLabel').hidden=scope.value!=='future';
    field(outer,'sourceTime').onchange=e=>{const computed=slotForClock(e.target.value,date);if(computed)field(outer,'slotId').value=computed;};
    outer.querySelector('#ntMoreActions').onclick=()=>openActions(tpl,date,day,outer,row);
    const saveEditButton=outer.querySelector('#ntSaveEdit');
    if(view==='week'&&tpl&&!special)saveEditButton.textContent='Add to Pending Changes';
    // Existing one-off records beyond the new limit remain stored but cannot
    // receive a new one-day override; they have no recurring save alternative.
    if(!isDateOnlyAllowed(date)&&!tpl&&special!=='compliance'){
      saveEditButton.disabled=true;
      error(outer,'Existing Date Only task is outside the 90-day edit window. Its record is preserved.');
    }
    let saveBusy=false;
    saveEditButton.onclick=async()=>{
      // A second tap during validation/confirmation must not start another save.
      if(saveBusy)return;
      saveBusy=true;
      outer.dataset.saving='true';
      setButtonLoading(saveEditButton,true,'Reviewing…');
      let savedFeedback='Task saved.',savedNotice='success';
      const entered=changeValues(outer);error(outer,'');
      if(locked){delete entered.taskName;delete entered.reportCategory;delete entered.photoRequired;if(cleaning)delete entered.assignedTo;}
      const original={taskName:name,sourceTime:time,slotId:slot,assignedTo:who,
        effortMinutes:effort===''?null:Number(effort),reportCategory:category,photoRequired:Boolean(photo)};
      const c=Object.fromEntries(Object.entries(entered).filter(([key,value])=>value!==original[key]));
      // The on-screen staff member is sometimes a Sunday rotating default.
      // Saving unrelated fields must NEVER convert that default to a permanent
      // recurring assignment. Only a manager's actual staff change overrides it.
      if(scope.value==='future'&&Object.hasOwn(c,'assignedTo'))c.rotationAssignmentOverride=true;
      if(!Object.keys(c).length&&!(scope.value==='future'&&tpl&&(!rule||rule.active===false))){error(outer,'No changes detected. Choose a different value before saving.');saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;}
      if((!locked&&!entered.taskName)||!HHMM.test(entered.sourceTime)||entered.effortMinutes!==null&&(!Number.isInteger(entered.effortMinutes)||entered.effortMinutes<=0)){error(outer,'Check task name, time and effort minutes.');saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;}
      // Weekly Editor stages ordinary task edits. No Firebase read/write or
      // full schedule reload happens until Review & Save All is confirmed.
      if(view==='week'&&tpl&&!special){
        if(isLifecycleInactive(lifecycle.get(tpl.id)||[],date)){
          error(outer,'This task is Paused or Ended. Open More Actions → Restart / Resume before editing.');
          saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;
        }
        const selectedScope=scope.value,eff=selectedScope==='future'?outer.querySelector('#ntEditEffective').value:date;
        if(selectedScope==='future'&&(!/^\d{4}-\d{2}-\d{2}$/.test(eff)||eff<todayISO())){
          error(outer,'Choose a current or future effective date.');saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;
        }
        if(selectedScope==='once'&&!isDateOnlyAllowed(date)){
          error(outer,'Date Only edits are limited to '+dateOnlyMaxISO());saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;
        }
        if(selectedScope==='future'&&(!rule||rule.active===false)){
          if(entered.effortMinutes===null){error(outer,'Enter a positive effort for this newly scheduled weekday.');saveBusy=false;delete outer.dataset.saving;setButtonLoading(saveEditButton,false);return;}
          c.active=true;
        }
        addPending({scope:selectedScope==='future'?'future':'once',templateTaskId:tpl.id,day,date,effectiveFrom:eff,changes:c,taskName:name});
        outer.remove();showToast('Change added to Pending Changes. Nothing saved yet.','info');return;
      }
      try{
        if(scope.value==='future'&&special==='compliance'){
          const effective=outer.querySelector('#ntEditEffective').value;
          if(!/^\d{4}-\d{2}-\d{2}$/.test(effective)||effective<todayISO())throw new Error('Choose a current or future recurring effective date.');
          const target=nextWeekday(effective,day);
          setButtonLoading(saveEditButton,true,'Checking exceptions…');
          const conflicts=await reviewRead(previewComplianceRecurringExceptions(row.complianceRuleId,day,target),'Compliance exception review');
          let getSpecialChoices=()=>({});
          if(conflicts.length){
            const box=outer.querySelector('#ntEditConflicts');box.hidden=false;
            const changes={...(Object.hasOwn(c,'assignedTo')?{assignedTo:entered.assignedTo}:{}),
              ...(Object.hasOwn(c,'sourceTime')?{sourceTime:entered.sourceTime}:{}),
              ...(Object.hasOwn(c,'slotId')?{slotId:entered.slotId}:{}),
              ...(Object.hasOwn(c,'effortMinutes')?{effortMinutes:entered.effortMinutes}:{})};
            const items=conflicts.map(x=>({key:`${row.complianceRuleId}|${x.date}`,date:x.date,taskName:x.taskName,
              details:reviewChangeRows(changes,x,staffName),
              description:'This Compliance task has a saved Date Only change. Keep its protected fields or approve only the listed field changes.',
              keepLabel:'Keep this date’s existing exception. Unrelated fields may still follow the updated recurring rule.',
              replaceTitle:'Apply changed fields on this date',replaceLabel:'Replace only the explicitly reviewed fields, leaving other one-date settings intact.'}));
            box.innerHTML=exceptionReviewHTML(items,{prefix:'ntComplianceExceptions',title:'Compliance date exceptions',description:'Choose separately for each date before saving the recurring compliance rule.'})+
              '<div class="nt-editor-actions"><button type="button" class="btn secondary" id="ntComplianceBack">Cancel review</button><button type="button" class="btn" id="ntComplianceApprove">Continue with these choices</button></div>';
            getSpecialChoices=setupExceptionReview(box,items,{prefix:'ntComplianceExceptions'});
            setButtonLoading(saveEditButton,false);
            const proceed=await new Promise(resolve=>{
              box.querySelector('#ntComplianceBack').onclick=()=>resolve(false);
              box.querySelector('#ntComplianceApprove').onclick=()=>resolve(true);
            });
            if(!proceed){box.hidden=true;return;}
          }
          setButtonLoading(saveEditButton,true,'Awaiting confirmation…');
          const ok=await confirmAction({title:'Update future compliance scheduling?',message:`Change ${name} every ${day} from ${target}?`,details:`Only date-only exceptions through ${addDaysISO(target,90)} are reviewed. Older protected exceptions and completed history remain unchanged. Task name and checklist stay in Compliance Checks.`,confirmText:'Save Recurrence'});if(!ok)return;
          setButtonLoading(saveEditButton,true,'Saving…');
          await updateComplianceRecurringRule(row.complianceRuleId,day,{...(Object.hasOwn(c,'assignedTo')?{staffId:entered.assignedTo}:{}),...(Object.hasOwn(c,'sourceTime')?{time:entered.sourceTime}:{}),...(Object.hasOwn(c,'slotId')?{slotId:entered.slotId}:{}),...(Object.hasOwn(c,'effortMinutes')?{effortMinutes:entered.effortMinutes}:{})},target,user,getSpecialChoices());
        }else if(scope.value==='future'){
          const effective=outer.querySelector('#ntEditEffective').value;
          if(!/^\d{4}-\d{2}-\d{2}$/.test(effective)||effective<todayISO())throw new Error('Choose a current or future recurring effective date.');
          const target=nextWeekday(effective,day);
          const changes=[{templateTaskId:tpl.id,day,changes:{...c,active:true}}];
          setButtonLoading(saveEditButton,true,'Checking exceptions…');
          const conflicts=await reviewRead(previewRecurringExceptions(changes,target),'Recurring exception review');
          let replace=false;
          if(conflicts.length){
            const box=outer.querySelector('#ntEditConflicts');box.hidden=false;
            box.innerHTML=`<div class="nt-editor-warning"><b>${conflicts.length} date-only exception(s)</b> · ${conflicts.slice(0,10).map(x=>clean(x.date)).join(', ')}</div><label><input type="radio" name="ntReplace" value="keep" checked> Keep existing exceptions</label><label><input type="radio" name="ntReplace" value="replace"> Replace existing exceptions</label>`;
          }
          setButtonLoading(saveEditButton,true,'Checking availability…');
          const warnings=await availabilityWarnings(target,entered,row?.id||'');
          setButtonLoading(saveEditButton,true,'Awaiting confirmation…');
          const ok=await confirmAction({title:'Save recurring task change?',message:`Apply ${name} every ${day} from ${target}?`,details:`${Object.hasOwn(c,'assignedTo')?`Assigned staff: ${staffName(who)} → ${staffName(entered.assignedTo)}. `:''}${conflicts.length} existing one-day exception(s) through ${addDaysISO(target,90)}. Existing exceptions beyond that window and completed history are protected. ${warnings.join(' ')}`,confirmText:'Save Recurrence'});
          if(!ok)return;
          replace=outer.querySelector('input[name="ntReplace"]:checked')?.value==='replace';
          setButtonLoading(saveEditButton,true,'Saving…');
          await saveBulkRecurringEdits({changes,effectiveFrom:target,replaceExceptions:replace},user);
          if(!replace&&conflicts.some(x=>x.date===date)){savedFeedback='Recurring schedule saved, but this date kept an existing date-only exception. Today’s displayed assignment will not change.';savedNotice='warning';}
          else savedFeedback=`Recurring ${day} assignment updated from ${target}${Object.hasOwn(c,'assignedTo')?` to ${staffName(entered.assignedTo)}`:''}.`;
        }else{
          if(!isDateOnlyAllowed(date))return error(outer,'Date Only changes can be made only through '+dateOnlyMaxISO()+' (90 days from today).');
          if(!row?.id)return error(outer,'No saved occurrence exists for this date. Choose future recurrence instead.');
          setButtonLoading(saveEditButton,true,'Checking availability…');
          const warnings=await availabilityWarnings(date,entered,row.id);
          setButtonLoading(saveEditButton,true,'Awaiting confirmation…');
          const ok=await confirmAction({title:'Save selected date only?',message:`Change ${name} on ${date} only?`,details:`${Object.hasOwn(c,'assignedTo')?`Assigned staff: ${staffName(who)} → ${staffName(entered.assignedTo)}. `:''}Other days unchanged. ${warnings.join(' ')}`,confirmText:'Save This Date'});
          if(!ok)return;
          setButtonLoading(saveEditButton,true,'Saving…');
          await saveDayTaskEdit(row.id,date,c,user);
          savedFeedback=`Saved for ${day} ${date} only${Object.hasOwn(c,'assignedTo')?`: ${staffName(who)} → ${staffName(entered.assignedTo)}`:''}. Other dates unchanged.`;
        }
        // Remove the editor only after the one confirmed save succeeds.
        outer.remove();if(view==='week')await loadWeek();else await refreshDay();showToast(savedFeedback,savedNotice);
      }catch(e){error(outer,e.message||'Save failed. No success reported.');}
      finally{saveBusy=false;delete outer.dataset.saving;if(outer.isConnected)setButtonLoading(saveEditButton,false);}
    };
  }
  async function openActions(tpl,date,day,parent,row){
    const name=tpl?.taskName||row?.taskName||'Task';
    const outer=dialog('More Actions',`${name} · ${day} ${date}`,`
      <section class="nt-editor-section"><h3>Task schedule actions</h3>
      <label>Action<select id="ntLifeKind"><option value="cancel">Skip This Date Only</option>${tpl?'<option value="removeweekday">Remove This Weekday Going Forward</option><option value="end">End Task on All Weekdays</option><option value="rename">Rename Task Globally</option><option value="pause">Pause for a period</option><option value="resume">Resume</option><option value="restart">Restart</option>':''}</select></label>
      <label>Start / occurrence date<input type="date" id="ntLifeDate" value="${date}" min="${todayISO()}"></label>
      <label id="ntLifeUntilLabel" hidden>Pause until (inclusive)<input type="date" id="ntLifeUntil" value="${addDaysISO(date,7)}" min="${date}"></label><label id="ntLifeRenameLabel" hidden>New name for all scheduled weekdays<input id="ntLifeNewName" value="${clean(name)}"></label>
      <label>Reason (optional)<textarea rows="2" id="ntLifeReason" placeholder="Optional note"></textarea></label>
      <p class="nt-editor-note">Past completions and audit history are never deleted.</p></section>
      <div class="nt-editor-actions"><button type="button" class="btn secondary" data-close>Back</button><button type="button" id="ntLifeConfirm" class="btn">Confirm Action</button></div>`);
    const kind=outer.querySelector('#ntLifeKind');kind.onchange=()=>{outer.querySelector('#ntLifeUntilLabel').hidden=kind.value!=='pause';outer.querySelector('#ntLifeRenameLabel').hidden=kind.value!=='rename';};
    const lifecycleButton=outer.querySelector('#ntLifeConfirm');
    lifecycleButton.onclick=()=>runActionOnce(lifecycleButton,async()=>{
      outer.dataset.saving='true';
      setButtonLoading(lifecycleButton,true,'Reviewing…');
      try{
      const type=kind.value,chosen=outer.querySelector('#ntLifeDate').value,until=outer.querySelector('#ntLifeUntil').value,reason=outer.querySelector('#ntLifeReason').value;
      if(chosen<todayISO()||type==='pause'&&until<chosen)return error(outer,'Choose valid current or future dates.');
      if(type==='cancel'&&!isDateOnlyAllowed(chosen))return error(outer,'One-day cancellation is limited to '+dateOnlyMaxISO()+' (90 days ahead).');
      if(type==='rename'&&!outer.querySelector('#ntLifeNewName').value.trim())return error(outer,'Enter a new task name.');
      if(type==='rename'&&outer.querySelector('#ntLifeNewName').value.trim()===name.trim())return error(outer,'The name has not changed.');
      // Stage ALL standard weekly task actions without a Firebase write.
      // Day Editor retains its original immediate confirmation workflow.
      if(view==='week'&&tpl){
        const entry=type==='cancel'?{scope:'skip',templateTaskId:tpl.id,day:dayKey(chosen),date:chosen,reason,taskName:name}:
          type==='removeweekday'?{scope:'future',templateTaskId:tpl.id,day,effectiveFrom:nextWeekday(chosen,day),date,changes:{active:false},taskName:name}:
          type==='rename'?{scope:'rename',templateTaskId:tpl.id,effectiveFrom:chosen,newName:outer.querySelector('#ntLifeNewName').value.trim(),taskName:name}:
          {scope:'lifecycle',templateTaskId:tpl.id,type,date:chosen,until,reason,taskName:name};
        addPending(entry);outer.remove();parent?.remove();showToast('Task action staged. Review & Save All to apply.','info');return;
      }
      try{
        const ok=await confirmAction({title:'Confirm schedule action?',message:`${type==='cancel'?'Cancel':type} ${name} ${type==='cancel'?'on':'from'} ${chosen}${type==='pause'?' to '+until:''}?`,details:'Completed history remains unchanged; reason optional.',confirmText:'Confirm Action'});
        if(!ok)return;
        if(type==='cancel'){
          await ensureTasksForDate(chosen);
          const record=(await getTasksForDate(chosen,{ensure:false})).find(x=>tpl?x.templateTaskId===tpl.id:x.id===row?.id);
          if(!record)throw new Error('No scheduled occurrence found on that date.');
          await cancelTaskToday(record.id,user,reason);
        }else if(type==='removeweekday')await saveMixedScheduleEdits([{scope:'future',templateTaskId:tpl.id,day,effectiveFrom:chosen,changes:{active:false},taskName:name}],user);
        else if(type==='rename')await saveMixedScheduleEdits([{scope:'rename',templateTaskId:tpl.id,effectiveFrom:chosen,newName:outer.querySelector('#ntLifeNewName').value.trim(),taskName:name}],user);
        else await saveLifecycleAction({templateTaskId:tpl.id,type,date:chosen,until,reason},user);
        outer.remove();parent?.remove();showToast('Task action saved.','success');await refreshDay();if(view==='week')await loadWeek();
      }catch(e){error(outer,e.message||'Action could not be saved.');}
      }finally{delete outer.dataset.saving;if(outer.isConnected)setButtonLoading(lifecycleButton,false);}
    });
  }
  function openWeeklyCreator(){
    const begin=week(),outer=dialog('Create Task',`Week commencing ${begin} · Select days first`,`
      <div id="ntCreateStep1"><h3>1. Select weekdays</h3><div class="nt-create-days">${WEEK_DAYS.map(d=>`<label><input type="checkbox" data-create-day="${d}"> ${d}</label>`).join('')}</div><button id="ntCreateWeekdays" class="btn secondary small">Weekdays</button> <button id="ntCreateEveryday" class="btn secondary small">Every day</button></div>
      <form class="nt-editor-form" onsubmit="return false"><label class="nt-wide">Task name<input name="taskName" required placeholder="Enter task name"></label>
      <label>Category<select name="reportCategory">${optionHTML(categories.map(x=>({value:x,label:x})),'Daily Operations')}</select></label>
      <label>Scheduled time<input type="time" name="sourceTime" value="09:00" required></label>
      <label>Time slot<select name="slotId">${optionHTML(slots,slotForClock('09:00',begin))}</select></label>
      <label>Assigned staff<select name="assignedTo">${staffOptions('')}</select></label>
      <label>Effort (minutes)<input type="number" name="effortMinutes" value="15" min="1" step="1"></label>
      <label class="nt-check-photo">Photo required<input type="checkbox" name="photoRequired"></label></form>
      <section class="nt-editor-section"><h3>2. Choose save scope</h3><label><input type="radio" name="ntCreateScope" value="week"> One-time · selected dates in this week (within 90 days)</label><label><input type="radio" name="ntCreateScope" value="future" checked> Recurring · selected weekdays going forward</label><label id="ntCreateEffectiveLabel">Recurring effective from<input id="ntCreateEffective" type="date" value="${begin<todayISO()?todayISO():begin}" min="${todayISO()}"></label><p class="nt-editor-note">Each weekday can be edited independently after creation. Past dates cannot be created.</p></section>
      <div id="ntCreateReview" hidden></div><div class="nt-editor-actions"><button type="button" class="btn secondary" data-close>Cancel</button><button type="button" id="ntCreateReviewButton" class="btn">Review Task</button></div>`);
    outer.querySelector('#ntCreateWeekdays').onclick=()=>outer.querySelectorAll('[data-create-day]').forEach(x=>x.checked=WEEK_DAYS.indexOf(x.dataset.createDay)<5);
    outer.querySelector('#ntCreateEveryday').onclick=()=>outer.querySelectorAll('[data-create-day]').forEach(x=>x.checked=true);
    field(outer,'sourceTime').onchange=ev=>field(outer,'slotId').value=slotForClock(ev.target.value,begin);
    outer.querySelectorAll('[name="ntCreateScope"]').forEach(x=>x.onchange=()=>outer.querySelector('#ntCreateEffectiveLabel').hidden=outer.querySelector('[name="ntCreateScope"]:checked').value!=='future');
    const createReviewButton=outer.querySelector('#ntCreateReviewButton');
    createReviewButton.onclick=()=>runActionOnce(createReviewButton,async()=>{
      const c=changeValues(outer),days=[...outer.querySelectorAll('[data-create-day]:checked')].map(x=>x.dataset.createDay),saveScope=outer.querySelector('[name="ntCreateScope"]:checked').value,effectiveFrom=outer.querySelector('#ntCreateEffective').value;
      if(!days.length||!c.taskName||!HHMM.test(c.sourceTime)||!(Number(c.effortMinutes)>0))return error(outer,'Select weekdays and enter valid task name, time and effort.');
      if(saveScope==='future'&&(!effectiveFrom||effectiveFrom<todayISO()))return error(outer,'Select a valid current/future effective date.');
      if(saveScope==='week'&&days.some(d=>!isDateOnlyAllowed(dateOf(d))))return error(outer,'One-time tasks must be between today and '+dateOnlyMaxISO()+'. Choose another week or recurring scope.');
      const review=outer.querySelector('#ntCreateReview');review.hidden=false;
      review.innerHTML=`<div class="nt-editor-warning"><b>${clean(c.taskName)}</b><p>${days.join(', ')} · ${clean(c.sourceTime)} · ${clean(staffName(c.assignedTo))} · ${c.effortMinutes} min</p><p>${saveScope==='week'?'This week only · one-time':'Recurring every selected weekday'} from ${clean(saveScope==='week'?begin:effectiveFrom)}</p></div><button type="button" class="btn" id="ntCreateConfirm">Confirm & Create</button>`;
      review.querySelector('#ntCreateConfirm').onclick=()=>runActionOnce(review.querySelector('#ntCreateConfirm'),async()=>{
        const b=review.querySelector('#ntCreateConfirm');
        outer.dataset.saving='true';setButtonLoading(b,true,'Creating…');
        try{await createWeeklyMultiDayTask({weekStart:begin,effectiveFrom,weekdays:days,scope:saveScope,data:c},user);outer.remove();showToast('Selected task days created.','success');await loadWeek();await refreshDay();}
        catch(err){error(outer,err.message||'Could not create task');}
        finally{delete outer.dataset.saving;if(outer.isConnected)setButtonLoading(b,false);}
      });
    });
  }
  function pendingKey(e){
    if(['once','skip'].includes(e.scope))return `date|${e.templateTaskId}|${e.date}`;
    if(e.scope==='future')return `future|${e.templateTaskId}|${e.day}`;
    if(e.scope==='rename')return `rename|${e.templateTaskId}`;
    return `lifecycle|${e.templateTaskId}|${e.type}|${e.date}`;
  }
  function addPending(entry){
    const key=pendingKey(entry),previous=pending.get(key);
    // Editing the same task/day a second time must not silently discard an
    // earlier staged field. The manager can Undo the combined pending item.
    if(previous&&previous.scope===entry.scope&&['future','once'].includes(entry.scope)&&
      (entry.scope!=='future'||previous.effectiveFrom===entry.effectiveFrom)){
      entry={...previous,...entry,changes:{...previous.changes,...entry.changes}};
    }
    pending.set(key,entry);renderWeek();
  }
  function renderPending(){
    const count=pending.size;
    $('#ntPendingCount').textContent=`(${count})`;
    $('#ntPendingReview').disabled=!count;
    $('#ntPendingDiscard').disabled=!count;
    $('#ntPendingList').innerHTML=count?[...pending.entries()].map(([key,e])=>{
      const label=e.scope==='rename'?`Rename globally from ${e.effectiveFrom} → ${e.newName}`:
        e.scope==='lifecycle'?`${e.type.toUpperCase()} from ${e.date}`:
        e.scope==='skip'?`Skip on ${e.date}`:
        e.scope==='future'?`Every ${e.day} from ${e.effectiveFrom}`:`${e.day} ${e.date} only`;
      const detail=e.changes?Object.entries(e.changes).map(([f,v])=>`${f}: ${f==='assignedTo'?staffName(v):v}`).join(' · '):'';
      return `<div class="nt-pending-entry"><div><b>${clean(e.taskName||templates.find(t=>t.id===e.templateTaskId)?.taskName||'Task')}</b><small>${clean(label)}</small><small>${clean(detail)}</small></div><button type="button" class="btn secondary small" data-pending-remove="${clean(key)}">Undo</button></div>`;
    }).join(''):'<p class="muted">No pending changes. Click any weekday cell or select Bulk Edit.</p>';
  }
  $('#ntPendingList').addEventListener('click',e=>{
    const b=e.target.closest('[data-pending-remove]');if(!b)return;
    pending.delete(b.dataset.pendingRemove);$('#ntPendingReviewBox').hidden=true;renderWeek();
  });
  $('#ntPendingDiscard').onclick=async()=>{
    if(!pending.size)return;
    const ok=await confirmAction({title:'Discard all unsaved changes?',message:`Discard ${pending.size} changes without saving?`,confirmText:'Discard'});
    if(ok){pending.clear();$('#ntPendingReviewBox').hidden=true;renderWeek();}
  };
  $('#ntPendingReview').onclick=()=>runActionOnce($('#ntPendingReview'),reviewPending);
  async function reviewPending(){
    if(!pending.size)return;
    const entries=[...pending.values()],box=$('#ntPendingReviewBox');box.hidden=false;
    if(entries.some(e=>['once','skip'].includes(e.scope)&&!isDateOnlyAllowed(e.date)))return box.innerHTML='<p class="nt-editor-error">A Date Only change is outside the 90-day limit. Remove it from the pending queue.</p>';
    try{
      const exceptions=await reviewRead(previewScheduleExceptions(entries),'Pending exception review');
      const exceptionItems=exceptions.map(x=>{
        const relevant=entries.filter(e=>e.templateTaskId===x.templateTaskId&&(
          e.scope==='future'&&dayKey(x.date)===e.day&&x.date>=e.effectiveFrom||
          e.scope==='rename'&&x.date>=e.effectiveFrom||
          e.scope==='lifecycle'&&x.date>=e.date));
        const proposed=Object.assign({},...relevant.map(e=>e.changes||(
          e.scope==='rename'?{taskName:e.newName}:
          e.scope==='lifecycle'?{status:['end','pause'].includes(e.type)?'cancelled':'pending'}:{})));
        const previousFields=Array.isArray(x.dayOnlyFields)&&x.dayOnlyFields.length?x.dayOnlyFields:[];
        const overlap=Object.keys(proposed).filter(key=>previousFields.includes(key)||key==='assignedTo'&&previousFields.includes('assignedName'));
        return {key:`${x.templateTaskId}|${x.date}`,taskName:x.taskName,date:x.date,
          details:reviewChangeRows(proposed,x,staffName),
          description:overlap.length?`The saved exception protects: ${previousFields.map(y=>FIELD_NAMES[y]||y).join(', ')}. Your proposed change overlaps ${overlap.map(y=>FIELD_NAMES[y]||y).join(', ')}.`:
            'This date has an existing exception. The default keeps its protected fields while applying unrelated recurring changes.',
          keepLabel:'Protect the saved Date Only fields. Other, non-conflicting recurring edits can still apply.',
          replaceTitle:'Replace the conflicting fields on this date',
          replaceLabel:'Apply only the proposed changed fields to this date. Other one-date overrides remain protected.'};
      });
      const proposedSummaries=entries.map(e=>{
        const tpl=templates.find(t=>t.id===e.templateTaskId);
        const when=e.scope==='future'?nextWeekday(e.effectiveFrom,e.day):e.date||e.effectiveFrom;
        const before=tpl&&when?ruleForDate(tpl,when)||{}:{};
        const oldFields={...before,assignedTo:before.assigneeId};
        const description=e.scope==='future'?`Every ${e.day} from ${e.effectiveFrom}`:
          e.scope==='rename'?`All scheduled weekdays from ${e.effectiveFrom}`:
          e.scope==='lifecycle'?`${e.type} from ${e.date}`:e.scope==='skip'?`Skip ${e.date}`:`${e.day}, ${e.date}`;
        const changed=e.changes|| (e.scope==='rename'?{taskName:e.newName}:e.scope==='lifecycle'?{status:e.type}:{});
        return `<article class="nt-review-form-summary"><b>${clean(e.taskName||tpl?.taskName||'Task')}</b>
          <small>${clean(description)}</small>${reviewChangeRows(changed,oldFields,staffName)}</article>`;
      });
      box.innerHTML=`<h3>Review all ${entries.length} changes</h3>
        <p class="nt-review-summary">Review each change and any conflicting Date Only arrangements below. Nothing is written to Firebase until you confirm. All completed history stays protected.</p>
        <div class="nt-pending-review-list">${proposedSummaries.join('')}</div>
        ${exceptionReviewHTML(exceptionItems,{prefix:'ntPendingException',title:'Existing Date Only exceptions',description:'Choose separately for each date. Keep is selected by default; replacements affect only explicitly shown fields.'})}
        <div class="nt-editor-actions"><button type="button" class="btn secondary" id="ntPendingBack">Keep editing</button><button type="button" class="btn" id="ntPendingCommit">Confirm Save All (${entries.length})</button></div>
        <div class="nt-editor-error" id="ntPendingError" role="alert"></div>`;
      const getChoices=setupExceptionReview(box,exceptionItems,{prefix:'ntPendingException'});
      box.querySelector('#ntPendingBack').onclick=()=>box.hidden=true;
      box.querySelector('#ntPendingCommit').onclick=()=>runActionOnce(box.querySelector('#ntPendingCommit'),async()=>{
        const b=box.querySelector('#ntPendingCommit');setButtonLoading(b,true,'Saving changes…');
        try{
          await saveMixedScheduleEdits(entries,user,{exceptionDecisions:getChoices(),exceptionSnapshots:Object.fromEntries(exceptions.map(x=>[`${x.templateTaskId}|${x.date}`,x]))});
          pending.clear();box.hidden=true;showToast(`${entries.length} changes saved together.`,`success`);
          await loadWeek();await refreshDay();
        }catch(error){box.querySelector('#ntPendingError').textContent=error.message||'Save failed. No changes removed from pending queue.';}
        finally{if(b.isConnected)setButtonLoading(b,false);}
      });
    }catch(error){box.innerHTML=`<div class="nt-editor-error">${clean(error.message||'Review failed; nothing saved.')}</div><button class="btn secondary small" type="button" id="ntPendingRetry">Retry Review</button>`;box.querySelector('#ntPendingRetry').onclick=reviewPending;}
  }
  const bulkChoices=[['assignedTo','Assigned staff'],['sourceTime','Scheduled time'],['slotId','Time slot'],['effortMinutes','Effort minutes'],['reportCategory','Category'],['photoRequired','Photo required']];
  function bulkValueHTML(key,controlId){
    const id=clean(controlId);
    if(key==='assignedTo')return `<select id="${id}">${staffOptions('')}</select>`;
    if(key==='sourceTime')return `<input id="${id}" type="time" value="10:00">`;
    if(key==='effortMinutes')return `<input id="${id}" type="number" min="1" value="15">`;
    if(key==='photoRequired')return `<select id="${id}"><option value="yes">Yes</option><option value="no">No</option></select>`;
    if(key==='reportCategory')return `<select id="${id}">${optionHTML(categories.map(x=>({value:x,label:x})),'Daily Operations')}</select>`;
    return `<select id="${id}">${optionHTML(slots,'S2')}</select>`;
  }
  function drawBulkValue(){
    $('#ntBulkValueHolder').innerHTML=bulkValueHTML($('#ntBulkField').value,'ntBulkValue');
  }
  let bulkNextId=0;
  function addBulkField(){
    const available=bulkChoices.filter(x=>!new Set([$('#ntBulkField').value,...[...document.querySelectorAll('.nt-bulk-extra-field')].map(e=>e.value)]).has(x[0]));
    if(!available.length)return showToast('All available fields are already included.','info');
    const id='ntBulkExtra'+(++bulkNextId),wrapper=document.createElement('div');wrapper.className='nt-bulk-extra-row';
    wrapper.innerHTML=`<label>Also change<select class="nt-bulk-extra-field">${optionHTML(available.map(([value,label])=>({value,label})),available[0][0])}</select></label><label>New value<span class="nt-bulk-extra-value">${bulkValueHTML(available[0][0],id)}</span></label><button type="button" class="btn secondary small nt-bulk-remove">Remove</button>`;
    wrapper.querySelector('.nt-bulk-extra-field').onchange=e=>{wrapper.querySelector('.nt-bulk-extra-value').innerHTML=bulkValueHTML(e.target.value,id);};
    wrapper.querySelector('.nt-bulk-remove').onclick=()=>wrapper.remove();
    $('#ntBulkExtraRows').append(wrapper);
  }
  function collectBulkChanges(){
    const input=[[$('#ntBulkField').value,$('#ntBulkValue').value],...[...document.querySelectorAll('.nt-bulk-extra-row')].map(row=>[row.querySelector('.nt-bulk-extra-field').value,row.querySelector('.nt-bulk-extra-value input,.nt-bulk-extra-value select')?.value||''])];
    const changes={};
    for(const [key,raw] of input){
      if(Object.hasOwn(changes,key))throw new Error('Each field can be changed only once. Remove duplicate fields.');
      const value=key==='effortMinutes'?Number(raw):key==='photoRequired'?raw==='yes':raw;
      if(key==='effortMinutes'&&(!Number.isInteger(value)||value<=0)||key==='sourceTime'&&!HHMM.test(String(value)))throw new Error('Enter valid positive effort and HH:MM scheduled times.');
      changes[key]=value;
    }
    return changes;
  }
  async function reviewBulk(){
    const box=$('#ntBulkReviewPanel');box.hidden=true;
    if(!selected.size)return showToast('Select task/day cells first.','warning');
    const scope=$('#ntBulkScope').value,effective=$('#ntBulkEffective').value;
    if(scope==='once'&&[...selected].some(k=>!isDateOnlyAllowed(dateOf(k.split('|')[1]))))return showToast('Date-only bulk changes must be no later than '+dateOnlyMaxISO()+' (90 days ahead).','warning');
    if(scope==='future'&&(!/^\d{4}-\d{2}-\d{2}$/.test(effective)||effective<todayISO()))return showToast('Choose a current or future recurring effective date.','warning');
    let changes;try{changes=collectBulkChanges();}catch(e){return showToast(e.message,'warning');}
    const edits=[...selected].map(k=>{const [templateTaskId,day]=k.split('|');return {templateTaskId,day,changes:{...changes}};});
    let conflicts,warnings;
    try{
      conflicts=scope==='future'?await reviewRead(previewRecurringExceptions(edits,effective),'Bulk exception review'):[];
      warnings=(await reviewRead(Promise.all(edits.map(async c=>{
        const task=templates.find(t=>t.id===c.templateTaskId),date=scope==='future'?nextWeekday(effective,c.day):dateOf(c.day),rule=ruleForDate(task,date)||{};
        const draft={sourceTime:rule.sourceTime||'',slotId:rule.slotId||'',assignedTo:rule.assigneeId||'',effortMinutes:rule.effortMinutes??0,...c.changes};
        return availabilityWarnings(date,draft);
      })),'Bulk availability review')).flat();
    }catch(e){showToast(e.message||'Review failed. Nothing saved.','error',{duration:10000});return;}
    const beforeAfter=edits.map(c=>{const tpl=templates.find(t=>t.id===c.templateTaskId),date=scope==='future'?nextWeekday(effective,c.day):dateOf(c.day),rule=ruleForDate(tpl,date)||{};
      const before={...rule,assignedTo:rule.assigneeId};return {c,tpl,date,details:reviewChangeRows(changes,before,staffName)};});
    box.hidden=false;
    box.innerHTML=`<div class="nt-editor-section"><h3>Review ${edits.length} changes</h3>
      <p>Changing <b>${clean(Object.keys(changes).join(', '))}</b></p>
      <p>Scope: <b>${scope==='future'?'Future recurrence from '+clean(effective):'These dates only'}</b></p><p class="nt-editor-note">${scope==='future'?'Exception review ends '+clean(addDaysISO(effective,90))+'; existing exceptions beyond that date remain protected.':'Date Only limit: '+clean(dateOnlyMaxISO())+'.'}</p>
      <div class="nt-bulk-review-list">${beforeAfter.map(x=>`<div><b>${clean(x.tpl?.taskName)} · ${x.c.day} (${x.date})</b>${x.details}</div>`).join('')}</div>
      ${conflicts.length?`<div class="nt-review-form-summary"><b>${conflicts.length} existing one-day exception(s)</b><p class="nt-review-hint">You can choose Keep or Replace for each affected task/date in the final Review &amp; Save All screen. Adding these bulk edits does not replace any exception.</p></div>`:''}
      ${warnings.length?`<div class="nt-editor-warning">Rota / workload warnings (saving allowed): ${[...new Set(warnings)].map(clean).join(' · ')}</div>`:''}
      <p class="nt-editor-note">Date-only changes are limited to 90 days ahead. Recurring rules continue indefinitely. Existing exceptions outside the review window and completed history stay untouched.</p>
      <div class="nt-editor-actions"><button type="button" id="ntBulkBack" class="btn secondary">Back</button><button type="button" id="ntBulkCommit" class="btn">Confirm & Save</button></div><div class="nt-editor-error"></div></div>`;
    box.querySelector('#ntBulkBack').onclick=()=>box.hidden=true;
    box.querySelector('#ntBulkCommit').textContent='Add to Pending Changes';
    box.querySelector('#ntBulkCommit').onclick=()=>{
      for(const edit of edits){
        const date=dateOf(edit.day);
        addPending({scope:scope==='future'?'future':'once',templateTaskId:edit.templateTaskId,day:edit.day,
          date,effectiveFrom:scope==='future'?effective:date,changes:edit.changes,
          taskName:templates.find(t=>t.id===edit.templateTaskId)?.taskName||'Task'});
      }
      selected.clear();box.hidden=true;bulk=false;$('#ntBulkControl').hidden=true;$('#ntBulkToggle').textContent='▢ Bulk Edit';
      renderWeek();showToast(`${edits.length} bulk edits staged. Nothing saved yet.`,'info');
    };
  }
}
