/* Sunday rotation controls; reads configuration until Manager explicitly saves.
   Never changes staff availability, completed tasks, or task history. */
import {
  todayISO,addDaysISO,dayKey,ruleForDate,getWeeklyTemplate,getSundayRotationConfig,
  sundayRotationVersionForDate,sundayEveningRotatorForDate,previewSundayRotationChange,saveSundayRotationConfig
} from './store.js';
import {escapeHtml,showToast,confirmAction,setButtonLoading} from './ui.js';
import {exceptionReviewHTML,setupExceptionReview} from './exception-review.js';

const $=id=>document.getElementById(id);
const safe=s=>escapeHtml(String(s??''));
const HHMM=/^([01]\d|2[0-3]):[0-5]\d$/;
const nextSunday=(date)=>addDaysISO(date,(7-(new Date(date+'T12:00:00').getDay()))%7);
export function initSundayRotationManager({user,getPeople,onSaved=async()=>{}}){
  const root=$('ntSundayRotationPanel');
  if(!root)return {load:async()=>{}};
  let version=null,order=[],templates=[],selectedTasks=new Set(),dirty=false,ready=false;
  const memberLabel=id=>getPeople().find(p=>p.id===id)?.name||'Unknown ('+id+')';
  const choices=()=>getPeople().filter(p=>p.active!==false&&(p.role==='staff'||p.role==='assignee'));
  const displayRows=()=>{
    $('ntSundayStaffOrder').innerHTML=order.map((id,i)=>`<div class="nt-rotation-person" data-id="${safe(id)}"><span class="nt-rotation-number">${i+1}</span><strong>${safe(memberLabel(id))}</strong><button class="btn secondary small" type="button" data-move="up" ${i===0?'disabled':''} aria-label="Move ${safe(memberLabel(id))} up">↑</button><button class="btn secondary small" type="button" data-move="down" ${i===order.length-1?'disabled':''} aria-label="Move ${safe(memberLabel(id))} down">↓</button><button class="btn secondary small" type="button" data-move="remove" ${order.length<=1?'disabled':''} aria-label="Remove ${safe(memberLabel(id))}">×</button></div>`).join('');
    const available=choices().filter(p=>!order.includes(p.id));
    $('ntSundayAddPerson').innerHTML=available.map(p=>`<option value="${safe(p.id)}">${safe(p.name||p.id)}</option>`).join('');
    $('ntSundayAddButton').disabled=!available.length;
  };
  const eligibleTasks=()=>templates.filter(t=>{
      const rule=ruleForDate(t,$('ntSundayEffective').value||nextSunday(todayISO()));
      const time=rule?.sourceTime||'';
      return rule?.active!==false&&rule&&HHMM.test(time)&&time>=$('ntSundayStart').value&&time<$('ntSundayEnd').value;
    });
  const displayTasks=()=>{
    const active=eligibleTasks();
    $('ntSundayTasks').innerHTML=active.length?active.map(t=>`<label class="nt-rotation-task"><input type="checkbox" data-rotation-task="${safe(t.id)}" ${selectedTasks.has(t.id)?'checked':''}><span>${safe(t.taskName)}</span><small>${safe(ruleForDate(t,$('ntSundayEffective').value)?.sourceTime||'')}</small></label>`).join(''):'<p class="muted">No eligible recurring Sunday tasks in this time range. You can save an empty task selection to disable automatic task reassignment.</p>';
  };
  const getProposed=()=>({effectiveFrom:$('ntSundayEffective').value,start:$('ntSundayStart').value,end:$('ntSundayEnd').value,staffIds:order.slice(),taskIds:[...selectedTasks].filter(id=>eligibleTasks().some(t=>t.id===id))});
  const displayPreview=()=>{
    const proposal=getProposed(),box=$('ntSundayPreview');
    if(!proposal.staffIds.length||!proposal.effectiveFrom||dayKey(proposal.effectiveFrom)!=='Sun'){
      box.textContent='Choose a Sunday effective date and at least one staff member.';return;
    }
    const config={versions:[{...proposal,anchor:proposal.effectiveFrom}]};
    box.innerHTML=Array.from({length:8},(_,i)=>{
      const date=addDaysISO(proposal.effectiveFrom,i*7),person=sundayEveningRotatorForDate(date,config);
      return `<div class="nt-rotation-preview-row"><time>${safe(date)}</time><strong>${safe(memberLabel(person))}</strong><span>${safe(proposal.start)}–${safe(proposal.end)}</span></div>`;
    }).join('');
    $('ntSundayDirty').hidden=!dirty;
  };
  function paint(){displayRows();displayTasks();displayPreview();}
  window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
  async function load(){
    if(ready&&dirty){showToast('Sunday rotation has unsaved changes. Save or reload the page to discard them.','warning');return;}
    const panel=$('ntSundayRotationPanel'),message=$('ntSundayStatus');
    message.textContent='Loading Sunday rotation…';
    try{
      const [config,weekly]=await Promise.all([getSundayRotationConfig(),getWeeklyTemplate()]);
      templates=weekly;version=sundayRotationVersionForDate(config,nextSunday(todayISO()))||config.versions?.[0];
      const chosen=$('ntSundayEffective').value||nextSunday(todayISO());
      $('ntSundayEffective').value=chosen<todayISO()?nextSunday(todayISO()):chosen;
      $('ntSundayEffective').min=nextSunday(todayISO());
      version=sundayRotationVersionForDate(config,$('ntSundayEffective').value)||version;
      order=[...(version?.staffIds||[])];
      $('ntSundayStart').value=version?.start||'13:30';$('ntSundayEnd').value=version?.end||'22:00';
      // Legacy rotation has no explicit task opt-in list; initially show the
      // currently eligible tasks selected. The first save makes the scope explicit.
      selectedTasks=new Set(Array.isArray(version?.taskIds)?version.taskIds:templates.filter(t=>{
        const r=ruleForDate(t,$('ntSundayEffective').value);
        return r?.active!==false&&r&&!r.rotationAssignmentOverride&&r.sourceTime>='13:30'&&r.sourceTime<'22:00';
      }).map(t=>t.id));
      dirty=false;ready=true;paint();message.textContent='Choose Sunday tasks, then review any manual or one-date exceptions before saving. Unrelated staff availability remains unchanged.';
    }catch(err){message.textContent='Could not load the Sunday rotation: '+(err.message||err);ready=false;}
    panel.hidden=false;
  }
  $('ntSundayStaffOrder').addEventListener('click',e=>{
    const b=e.target.closest('button[data-move]');if(!b)return;
    const id=b.closest('[data-id]')?.dataset.id,index=order.indexOf(id);if(index<0)return;
    const move=b.dataset.move;
    if(move==='remove')order.splice(index,1);
    else{const target=index+(move==='up'?-1:1);if(target<0||target>=order.length)return;[order[index],order[target]]=[order[target],order[index]];}
    dirty=true;paint();
  });
  $('ntSundayAddButton').onclick=()=>{const id=$('ntSundayAddPerson').value;if(id&&!order.includes(id)){order.push(id);dirty=true;paint();}};
  $('ntSundayTasks').addEventListener('change',e=>{
    const input=e.target.closest('[data-rotation-task]');if(!input)return;
    if(input.checked)selectedTasks.add(input.dataset.rotationTask);else selectedTasks.delete(input.dataset.rotationTask);
    dirty=true;displayPreview();
  });
  ['ntSundayStart','ntSundayEnd','ntSundayEffective'].forEach(id=>$(id).addEventListener('change',()=>{dirty=true;paint();$('ntSundayReview').hidden=true;}));
  $('ntSundaySave').onclick=async()=>{
    if(!ready)return showToast('Load the Sunday rotation first.','warning');
    const v=getProposed(),button=$('ntSundaySave'),status=$('ntSundayStatus'),review=$('ntSundayReview');
    if(!v.effectiveFrom||v.effectiveFrom<todayISO()||dayKey(v.effectiveFrom)!=='Sun')return showToast('Choose a current or future Sunday.','warning');
    if(!HHMM.test(v.start)||!HHMM.test(v.end)||v.start>=v.end)return showToast('Enter a valid Sunday start and end time.','warning');
    if(!v.staffIds.length)return showToast('Choose at least one staff member.','warning');
    if(v.taskIds.some(id=>!templates.some(t=>t.id===id)))return showToast('Task selection is out of date. Refresh the page.','warning');
    setButtonLoading(button,true,'Reviewing…');
    let preview;
    try{
      preview=await previewSundayRotationChange(v);
    }catch(error){
      status.className='nt-rotation-error';
      status.textContent='Could not review Sunday rotation: '+(error.code?`${error.code}: `:'')+(error.message||error);
      setButtonLoading(button,false);return;
    }
    setButtonLoading(button,false);
    const manualItems=preview.manual.map(x=>({key:x.key,taskName:x.taskName,date:'Every Sunday from '+v.effectiveFrom,
      description:`Previous recurring assignee: ${x.oldStaff}. New rotating assignee on ${v.effectiveFrom}: ${x.newStaff}.`,
      keepLabel:'Keep the previously manager-assigned Sunday employee. The task stays in the selected list but this rule is protected.',
      replaceTitle:'Enable Sunday rotation for this task',
      replaceLabel:'Approve rotation instead of the previous recurring Sunday assignee. Other weekdays and historical completions stay unchanged.'}));
    const dateItems=preview.dated.map(x=>({key:x.key,taskName:x.taskName,date:x.date,
      description:`Existing one-date assignee: ${x.oldStaff}. Rotating employee: ${x.newStaff}. Existing time: ${x.sourceTime||'Not recorded'}.`,
      keepLabel:'Keep this specific date’s saved assignment. The rotation still applies to other eligible Sundays.',
      replaceTitle:'Use the rotation on this date',
      replaceLabel:'Replace only the staff assignment for this date. Keep any separate time, effort and other one-date changes.'}));
    review.hidden=false;
    review.innerHTML=`<div class="nt-review-plan"><h4>Review Sunday Rotation</h4>
      <p><b>Effective:</b> ${safe(v.effectiveFrom)} · <b>Staff in sequence:</b> ${v.staffIds.length} · <b>Selected tasks:</b> ${v.taskIds.length} · <b>Hours:</b> ${safe(v.start)}–${safe(v.end)}</p>
      <p class="nt-review-hint">Selected tasks: ${v.taskIds.length?v.taskIds.map(id=>safe(templates.find(t=>t.id===id)?.taskName||id)).join(' · '):'None. No tasks will automatically rotate.'}</p>
      ${preview.readWarning?`<p class="nt-review-error">${safe(preview.readWarning)} You can save with all unavailable exceptions protected, but cannot approve replacing unreviewed one-date records.</p>`:''}
      ${exceptionReviewHTML([...manualItems,...dateItems],{prefix:'ntSunException',title:'Assignment exceptions',description:'Select Keep or Replace for each conflict. Keep is selected by default. Manager recurring assignments are changed only with explicit approval.'})}
      <p class="nt-review-safety">The configuration is saved first. Existing pending Sunday records are then synchronised; a synchronisation error will be reported separately without losing the selected task list.</p>
      <div class="nt-editor-actions"><button id="ntSundayBack" type="button" class="btn secondary">Back to editing</button>
      <button id="ntSundayCommit" type="button" class="btn">Confirm & Save Sunday Rotation</button></div>
      <div id="ntSundayReviewError" class="nt-review-error" role="alert"></div></div>`;
    const choices=setupExceptionReview(review,[...manualItems,...dateItems],{prefix:'ntSunException'});
    review.querySelector('#ntSundayBack').onclick=()=>{review.hidden=true;};
    review.querySelector('#ntSundayCommit').onclick=async()=>{
      const commit=review.querySelector('#ntSundayCommit'),errorBox=review.querySelector('#ntSundayReviewError');
      if(commit.disabled)return;
      const decided=choices(),manualApproved=preview.manual.filter(x=>decided[x.key]==='replace').map(x=>x.templateTaskId);
      const replaceDates=preview.dated.filter(x=>decided[x.key]==='replace').map(x=>({date:x.date,id:x.id,assignedTo:x.assignedTo,sourceTime:x.sourceTime,fields:x.fields}));
      setButtonLoading(commit,true,'Saving settings…');
      status.className='';status.textContent='Saving the Sunday rotation configuration…';
      try{
        // Do not change the original edit state until this transaction succeeds.
        const result=await saveSundayRotationConfig({...v,approveManualTaskIds:manualApproved,
          replaceDateExceptions:replaceDates,expectedEffectiveVersion:preview.expectedEffectiveVersion},user);
        dirty=false;review.hidden=true;
        let refreshWarning='';
        try{await load();await onSaved();}catch(error){refreshWarning=error.code||error.message||String(error);}
        const warnings=[...result.syncErrors,...(refreshWarning?[`Screen refresh: ${refreshWarning}`]:[])];
        status.className=warnings.length?'nt-rotation-error':'nt-rotation-success';
        status.textContent=warnings.length?
          `Sunday rotation configuration SAVED (${result.selectedTasks} selected tasks). ${result.updated} existing pending assignments refreshed, ${result.protectedCount} protected. Some refresh operations need attention: ${warnings.join(' | ')}. The selected tasks remain saved.`:
          `✓ Sunday rotation SAVED: ${result.selectedTasks} selected tasks; ${result.updated} pending assignments updated; ${result.protectedCount} protected exceptions. Completed history unchanged.`;
        showToast(warnings.length?'Sunday rotation saved; some pending assignments could not refresh.':'Sunday rotation saved successfully.',warnings.length?'warning':'success');
      }catch(error){
        const code=error.code?`${error.code}: `:'';
        errorBox.textContent=`Rotation configuration NOT saved: ${code}${error.message||String(error)}`;
        status.className='nt-rotation-error';status.textContent=errorBox.textContent;
        showToast('Sunday rotation save failed — see detailed error below.','error');
      }finally{if(commit.isConnected)setButtonLoading(commit,false);}
    };
    review.scrollIntoView({behavior:'smooth',block:'nearest'});
  };
  return {load};
}
