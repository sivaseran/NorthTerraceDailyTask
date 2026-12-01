/* Sunday rotation controls; reads configuration until Manager explicitly saves.
   Never changes staff availability, completed tasks, or task history. */
import {
  todayISO,addDaysISO,dayKey,ruleForDate,getWeeklyTemplate,getSundayRotationConfig,
  sundayRotationVersionForDate,sundayEveningRotatorForDate,saveSundayRotationConfig
} from './store.js';
import {escapeHtml,showToast,confirmAction,setButtonLoading} from './ui.js';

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
      order=[...(version?.staffIds||[])];
      const chosen=$('ntSundayEffective').value||nextSunday(todayISO());
      $('ntSundayEffective').value=chosen<todayISO()?nextSunday(todayISO()):chosen;
      $('ntSundayEffective').min=nextSunday(todayISO());
      version=sundayRotationVersionForDate(config,$('ntSundayEffective').value)||version;
      $('ntSundayStart').value=version?.start||'13:30';$('ntSundayEnd').value=version?.end||'22:00';
      // Legacy rotation has no explicit task opt-in list; initially show the
      // currently eligible tasks selected. The first save makes the scope explicit.
      selectedTasks=new Set(Array.isArray(version?.taskIds)?version.taskIds:templates.filter(t=>{
        const r=ruleForDate(t,$('ntSundayEffective').value);
        return r?.active!==false&&r&&!r.rotationAssignmentOverride&&r.sourceTime>='13:30'&&r.sourceTime<'22:00';
      }).map(t=>t.id));
      dirty=false;ready=true;paint();message.textContent='This panel changes only future Sunday rotation rules. Existing staff availability and completed tasks stay unchanged.';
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
  ['ntSundayStart','ntSundayEnd','ntSundayEffective'].forEach(id=>$(id).addEventListener('change',()=>{dirty=true;paint();}));
  $('ntSundaySave').onclick=async()=>{
    if(!ready)return showToast('Load the Sunday rotation first.','warning');
    const v=getProposed(),button=$('ntSundaySave'),status=$('ntSundayStatus');
    if(!v.effectiveFrom||v.effectiveFrom<todayISO()||dayKey(v.effectiveFrom)!=='Sun')return showToast('Choose a current or future Sunday.','warning');
    if(!HHMM.test(v.start)||!HHMM.test(v.end)||v.start>=v.end)return showToast('Enter a valid shift start and end.','warning');
    if(!v.staffIds.length)return showToast('Choose at least one staff member.','warning');
    if(v.taskIds.some(id=>!templates.some(t=>t.id===id)))return showToast('Task selection is out of date. Refresh the page.','warning');
    if(!v.taskIds.length){
      const ok=await confirmAction({title:'No Sunday tasks selected',message:'No tasks will be automatically reassigned by the new Sunday rotation.',confirmText:'Continue'});
      if(!ok)return;
    }
    const ok=await confirmAction({title:'Save future Sunday rotation?',message:`From ${v.effectiveFrom}, rotate ${v.staffIds.length} staff members for ${v.taskIds.length} selected task(s).`,details:'This does not update Staff Availability, change explicitly assigned task owners, overwrite completed records, or delete past rotation rules.',confirmText:'Save Rotation'});
    if(!ok)return;
    setButtonLoading(button,true,'Saving…');
    try{
      await saveSundayRotationConfig(v,user);
      dirty=false;status.textContent='✓ Sunday rotation saved. The upcoming Sunday preview now reflects the saved sequence.';
      showToast('Sunday rotation saved.','success');await load();await onSaved();
    }catch(err){status.textContent='Sunday rotation was NOT saved: '+(err.message||err);showToast('Sunday rotation save failed.','error');}
    finally{setButtonLoading(button,false);}
  };
  return {load};
}
