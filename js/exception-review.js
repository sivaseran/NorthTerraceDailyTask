/* Shared, readable exception approval for North Terrace Manager screens.
 * This module is presentation-only: never writes Firebase or changes a task. */
import {escapeHtml} from './ui.js';
const h=value=>escapeHtml(String(value??''));
export const FIELD_NAMES={assignedTo:'Assigned staff',assignedName:'Assigned staff',sourceTime:'Scheduled time',slotId:'Time slot',effortMinutes:'Effort minutes',taskName:'Task name',photoRequired:'Photo required',reportCategory:'Category',active:'Recurring status',status:'Task status'};
export function displayField(key,value,staffName=id=>id){
  if(value===undefined||value===null||value==='')return 'Not set';
  if(key==='assignedTo')return staffName(value)||'Unassigned';
  if(typeof value==='boolean')return value?'Yes':'No';
  return String(value);
}
export function reviewChangeRows(changes={},before={},staffName=id=>id){
  const fields=Object.entries(changes).filter(([key])=>key!=='rotationAssignmentOverride');
  if(!fields.length)return '<p class="nt-review-hint">No field changes.</p>';
  return `<div class="nt-review-diff">${fields.map(([key,value])=>`
    <div class="nt-review-diff-row"><strong>${h(FIELD_NAMES[key]||key)}</strong>
      <span class="nt-review-old">${h(displayField(key,before[key],staffName))}</span>
      <span class="nt-review-arrow" aria-label="changes to">→</span>
      <span class="nt-review-new">${h(displayField(key,value,staffName))}</span>
    </div>`).join('')}</div>`;
}
// items: {key,taskName,date,context,details,proposed,description,defaultChoice}
export function exceptionReviewHTML(items,{prefix='ntException',title='Existing exceptions',description='Keep existing exceptions unless you explicitly approve replacing them.'}={}){
  if(!items.length)return '';
  return `<section class="nt-review-exceptions" aria-label="${h(title)}">
    <div class="nt-review-exceptions-head"><div><h4>${h(title)} <span class="nt-exception-count">${items.length}</span></h4>
      <p>${h(description)}</p></div>
      <div class="nt-exception-mass-actions"><button type="button" data-nt-exception-all="keep" class="btn secondary small">Keep all</button><button type="button" data-nt-exception-all="replace" class="btn secondary small">Replace all</button></div></div>
    <div class="nt-exception-cards">${items.map((item,i)=>`<article class="nt-exception-card" data-review-index="${i}">
      <div class="nt-exception-card-head"><strong>${h(item.taskName||'Task')}</strong>
        <span>${h(item.date||item.context||'Recurring Sunday rule')}</span></div>
      ${item.description?`<p class="nt-review-hint">${h(item.description)}</p>`:''}
      ${item.details||''}
      ${item.proposed?`<p class="nt-review-hint">${h(item.proposed)}</p>`:''}
      <fieldset class="nt-exception-choices"><legend>How should this exception be handled?</legend>
      <label class="nt-exception-choice"><input type="radio" name="${h(prefix)}-${i}" value="keep" ${item.defaultChoice==='replace'?'':'checked'}>
        <span><b>Keep existing exception</b><small>${h(item.keepLabel||'Protect this date or recurring assignment. Unrelated changes can still apply.')}</small></span></label>
      <label class="nt-exception-choice"><input type="radio" name="${h(prefix)}-${i}" value="replace" ${item.defaultChoice==='replace'?'checked':''}>
        <span><b>${h(item.replaceTitle||'Apply the proposed change')}</b><small>${h(item.replaceLabel||'Replace only the conflicting fields shown above, not unrelated settings.')}</small></span></label>
      </fieldset></article>`).join('')}</div>
    <p class="nt-review-safety">Completed records and historical audit entries will not be changed. Choices apply only to the listed tasks and dates.</p>
  </section>`;
}
export function setupExceptionReview(root,items,{prefix='ntException'}={}){
  root.querySelectorAll('[data-nt-exception-all]').forEach(button=>button.addEventListener('click',()=>{
    const value=button.dataset.ntExceptionAll;
    items.forEach((_,i)=>{const input=root.querySelector(`input[name="${prefix}-${i}"][value="${value}"]`);if(input)input.checked=true;});
  }));
  return ()=>Object.fromEntries(items.map((item,i)=>[item.key,root.querySelector(`input[name="${prefix}-${i}"]:checked`)?.value||'keep']));
}
