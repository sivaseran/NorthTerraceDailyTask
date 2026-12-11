import {getTasksInRange,todayISO} from './store.js';
import {getHotFoodComplianceData,getHotFoodConfig,mondayOf,sundayOf} from './hot-food-store.js';
import {getComplianceRecords,getComplianceConfig} from './special-tasks.js';
import {escapeHtml as esc,showToast} from './ui.js';
// V4.5.21 — Manager-only, read-only weekly reports. Starred values are NOT measurements.
const key=v=>String(v??'').toLowerCase().trim();
const has=v=>v!==undefined&&v!==null&&v!=='';
const s=v=>esc(String(v??''));
const star=v=>`<span class="nt-report-reference">${s(v)}<sup>*</sup></span>`;
const datePlus=(v,n)=>{const d=new Date(v+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
const weekDays=a=>Array.from({length:7},(_,i)=>datePlus(a,i));
const dispDate=v=>new Date(v+'T12:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'short',weekday:'short'});
const actualStaff=r=>r?.completedByName||r?.performedByName||r?.createdByName||'—';
const assigned=r=>r?.assignedName||r?.originalAssignedName||r?.assignedTo||'—';
const legend='* Reference value, estimate or scheduled staff/time — not evidence that a measurement, check or disposal occurred. See the corresponding Exception Report.';
function table(headers,body,empty='No records'){return `<div class="nt-paper-scroll"><table class="nt-paper-table"><thead><tr>${headers.map(x=>`<th>${s(x)}</th>`).join('')}</tr></thead><tbody>${body||`<tr><td colspan="${headers.length}">${s(empty)}</td></tr>`}</tbody></table></div>`}
function paper(title,start,end,body){return `<article class="nt-report-paper"><header class="nt-paper-header"><strong>NORTH TERRACE SERVICE STATION · COUNTRYCHOICE</strong><h2>${s(title)}</h2><div>${s(start)} to ${s(end)}</div><div class="nt-paper-legend">${legend}</div></header>${body}</article>`}
function issuesTable(rows){return table(['Date','Issue','Check / Product','Staff','Details'],distinctIssues(rows).sort((a,b)=>a.date.localeCompare(b.date)).map(r=>`<tr><td>${s(r.date)}</td><td>${s(r.type)}</td><td>${s(r.name)}</td><td>${s(r.staff)}</td><td>${s(r.detail)}</td></tr>`).join(''),'No exceptions found in the saved records')}
const plusDays=(iso,n)=>datePlus(iso,n);
const dateDays=(start,end)=>{const a=[];for(let day=start;day<=end&&a.length<100;day=plusDays(day,1))a.push(day);return a};
const londonNow=()=>{const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());const x=Object.fromEntries(p.filter(v=>v.type!=='literal').map(v=>[v.type,v.value]));return {date:x.year+'-'+x.month+'-'+x.day,minutes:Number(x.hour)*60+Number(x.minute)}};
const taskTime=t=>String(t?.sourceTime||t?.scheduledTime||t?.time||t?.checkpointTime||'').match(/\d{1,2}:\d{2}/)?.[0]||'—';
const scheduledStaff=t=>star(assigned(t)+' · '+taskTime(t));
const notDue=t=>{const now=londonNow();return t.date>now.date||(t.date===now.date&&clockMinutes(taskTime(t))!==null&&clockMinutes(taskTime(t))>now.minutes)};
const distinctIssues=rows=>[...new Map(rows.map(r=>[r.date+'|'+r.type+'|'+r.name+'|'+r.detail,r])).values()];
const printClock=(record,task)=>{const time=record?.completedAt||task?.completedAt;if(time?.toDate)return time.toDate().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/London'});if(time instanceof Date)return time.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/London'});return '—'};
const clockMinutes=value=>{const match=String(value||'').match(/^(\d{1,2}):(\d\d)/);return match?Number(match[1])*60+Number(match[2]):null};
const checkGroup=(task,record)=>{const type=task?.complianceType||record?.type||'custom';if(type==='temperature')return /pm/i.test(task?.complianceRuleId||task?.taskName||record?.taskName||'')?'temperature_pm':'temperature_am';if(type==='custom')return `custom|${task?.complianceRuleId||task?.taskName||record?.taskName||'Other'}`;return type};
const reportSort=['temperature_am','temperature_pm','daily','weekly','sfbb_open','sfbb_close','custom'];
function complianceWeek(records,tasks,cfg,start,end){
 const issues=[],byRecord=new Map(records.map(r=>[r.taskId||r.id,r])),matched=new Set(),groups=new Map(),days=dateDays(start,end),today=todayISO();
 const add=(task,record)=>{const kind=checkGroup(task,record);if(!groups.has(kind))groups.set(kind,[]);groups.get(kind).push({task,record})};
 for(const task of tasks.filter(t=>t.specialType==='compliance')){const record=byRecord.get(task.id);if(record)matched.add(record.taskId||record.id);add(task,record)}
 for(const record of records)if(!matched.has(record.taskId||record.id))add({date:record.date,taskName:record.taskName,complianceType:record.type,status:'completed'},record);
 const rank=key=>{const index=reportSort.indexOf(key.split('|')[0]);return index<0?99:index};
 const sorted=[...groups].sort((a,b)=>rank(a[0])-rank(b[0])||a[0].localeCompare(b[0]));
 let output='';
 for(const [group,entries] of sorted){
  const kind=group.split('|')[0];
  const title=({temperature_am:'AM Temperature Check',temperature_pm:'PM Temperature Check',daily:'Daily Safety Check',weekly:'Weekly Safety Check',sfbb_open:'SFBB Opening Check',sfbb_close:'SFBB Closing Check'})[kind]||entries[0].task.taskName||'Custom Compliance';
  const byDate=new Map();
  for(const item of entries){if(!byDate.has(item.task.date))byDate.set(item.task.date,[]);byDate.get(item.task.date).push(item)}
  const cols=fn=>days.map(date=>{const events=byDate.get(date)||[];if(date>today)return '<td>·</td>';if(!events.length)return '<td>·</td>';const values=[...new Set(events.map(item=>!item.record&&notDue(item.task)?'·':fn(item)))];return `<td>${values.join('<br>')}</td>`}).join('');
  let body='';
  if(kind.startsWith('temperature')){
   const points=new Map((cfg.tempPoints||[]).map(p=>[p.id,p]));
   for(const {record} of entries)for(const temp of record?.result?.temperatures||[])if(!points.has(temp.id))points.set(temp.id,{id:temp.id,name:temp.id});
   for(const [id,p] of points){
    body+=`<tr><td>${s(p.name||id)} (°C)</td>${cols(({task,record})=>{const measured=(record?.result?.temperatures||[]).find(v=>v.id===id);if(!measured||!has(measured.reading)){if(record)issues.push({date:task.date,type:'Temperature not recorded',name:title,staff:assigned(task),detail:p.name||id});return star(has(p.limit)?p.limit:'NR')}if(measured.outOfRange){
      const base=`${p.name||id}: ${measured.reading}°C, recheck ${has(measured.recheck)?measured.recheck+'°C':'not recorded'}`;
      const newRecord=Object.prototype.hasOwnProperty.call(measured,'recheckOutOfRange');
      const status=newRecord?(measured.recheckOutOfRange?'Still out of range':'Recovered after recheck'):'';
      const details=measured.recheckOutOfRange?` · Corrective action: ${measured.correctiveAction||'not recorded'} · Management informed: ${measured.managementReported?'Yes':'No'}`:'';
      issues.push({date:task.date,type:measured.recheckOutOfRange?'Temperature remains out of range':'Out-of-range temperature',name:title,staff:actualStaff(record),detail:base+(status?' · '+status:'')+details});
     }return `${s(measured.reading)}${has(measured.recheck)?' / '+s(measured.recheck):''}`})}</tr>`;
   }
  }else{
   const configured=kind==='daily'?cfg.dailyItems:kind==='weekly'?cfg.weeklyItems:kind==='sfbb_open'?cfg.sfbbOpening:kind==='sfbb_close'?cfg.sfbbClosing:[];
   const labels=[...(configured||[])];
   for(const {task,record} of entries){for(const val of task.checklistSnapshot||[])if(!labels.includes(val))labels.push(val);for(const val of record?.result?.checks||[])if(val.item&&!labels.includes(val.item))labels.push(val.item)}
   if(!labels.length)labels.push('Overall result');
   for(const label of labels)body+=`<tr><td>${s(label)}</td>${cols(({task,record})=>{const answer=(record?.result?.checks||[]).find(v=>v.item===label);if(!answer){if(label==='Overall result'&&record?.result?.overall)return s(record.result.overall==='ok'?'OK':record.result.overall);if(record)issues.push({date:task.date,type:'Checklist not recorded',name:title,staff:assigned(task),detail:label});return star('OK')}if(answer.status==='issue')issues.push({date:task.date,type:'Checklist issue',name:title,staff:actualStaff(record),detail:label});return s(answer.status==='ok'?'OK':answer.status==='issue'?'Issue':answer.status)})}</tr>`;
  }
  body+=`<tr class="nt-paper-attribution"><td>Recorded by / time</td>${cols(({task,record})=>record?`${s(actualStaff(record))} · ${s(printClock(record,task))}`:scheduledStaff(task))}</tr>`;
  for(const {task,record} of entries)if(!record&&!notDue(task))issues.push({date:task.date,type:'Check not submitted',name:title,staff:assigned(task),detail:`Scheduled ${taskTime(task)} · ${task.status||'pending'}`});
  output+=`<section class="nt-check-block"><h3>${s(title)}</h3>${table(['Check',...days.map(dispDate)],body)}</section>`;
 }
 return {html:output||'<p>No compliance records found in this period.</p>',issues:distinctIssues(issues)};
}
function complianceReport(records,tasks,cfg,start,end){
 const output=[],issues=[];
 for(let begin=start;begin<=end;begin=datePlus(begin,7)){
  const finish=datePlus(begin,6)>end?end:datePlus(begin,6);
  const block=complianceWeek(records.filter(r=>r.date>=begin&&r.date<=finish),tasks.filter(t=>t.date>=begin&&t.date<=finish),cfg,begin,finish);
  output.push(`<section class="nt-report-period">${start===begin&&end===finish?'':`<h3>${s(begin)} to ${s(finish)}</h3>`}${block.html}</section>`);issues.push(...block.issues);
 }
 return {html:output.join(''),issues:distinctIssues(issues)};
}
function hotReport(data,cfg,start,end){
 const issues=[],html=[],holdLimit=Number(cfg.holdingPassC||63),coreLimit=Number(cfg.corePassC||75),today=londonNow().date;
 for(const date of dateDays(start,end)){
  if(date>today){html.push(`<p class="nt-no-cook-day"><b>${s(dispDate(date))}</b> — Not yet due.</p>`);continue}
  const batches=data.batches.filter(b=>b.date===date).sort((a,b)=>String(a.timeOutOven||'').localeCompare(String(b.timeOutOven||'')));
  const checks=data.checks.filter(c=>c.date===date);
  const noCook=data.tasks.filter(t=>t.date===date&&(t.hotFoodResult==='no_cooking'||t.noCookingRequired===true));
  const grouped=new Map();
  for(const batch of batches){const id=batch.sessionId||batch.timeOutOven||batch.id;if(!grouped.has(id))grouped.set(id,[]);grouped.get(id).push(batch)}
  if(!batches.length&&!noCook.length){html.push(`<p class="nt-no-cook-day"><b>${s(dispDate(date))}</b> — No cooking record available.</p>`);issues.push({date,type:'No cooking record',name:'Hot Food',staff:'—',detail:'No cooking batch or no-cooking confirmation.'});continue}
  let number=0;
  for(const [session,products] of grouped){
   number++;const first=products[0],out=clockMinutes(first.timeOutOven);
   const body=products.map(batch=>{
    const productSessions=[...grouped.values()].filter(rows=>rows.some(b=>b.productId===batch.productId)).length;
    const matched=checks.filter(c=>c.hotFoodSessionId===session||(!c.hotFoodSessionId&&productSessions===1)).flatMap(c=>(c.readings||[]).filter(r=>r.productId===batch.productId).map(r=>({c,r}))).sort((a,b)=>String(a.c.actualReadingTime||'').localeCompare(String(b.c.actualReadingTime||'')));
    const usedCheckIds=new Set();
    const hours=[1,2,3,4].map(hour=>{
     const target=out===null?null:out+hour*60;
     const hit=target===null?null:matched.find(({c})=>{const time=clockMinutes(c.actualReadingTime);return !usedCheckIds.has(c.id)&&time!==null&&Math.abs(time-target)<=30});
     if(hit)usedCheckIds.add(hit.c.id);
     if(!hit||!has(hit.r.temperatureC)){issues.push({date,type:'Holding reading not recorded',name:batch.productName||'',staff:batch.createdByName||'—',detail:`Session ${number}, hour ${hour}`});return star(holdLimit+'°C')}
     const temp=Number(hit.r.temperatureC);if(temp<holdLimit)issues.push({date,type:'Low holding temperature',name:batch.productName||'',staff:hit.c.performedByName||'—',detail:`${temp}°C, hour ${hour}`});return s(temp)+'°C';
    });
    if(!has(batch.coreTempC))issues.push({date,type:'Core reading not recorded',name:batch.productName||'',staff:batch.createdByName||'—',detail:`Session ${number}`});
    else if(Number(batch.coreTempC)<coreLimit)issues.push({date,type:'Low cooking temperature',name:batch.productName||'',staff:batch.createdByName||'—',detail:`${batch.coreTempC}°C`});
    const unconfirmed=batch.disposalConfirmed===false||batch.closeReason==='expiry_waste_pending_disposal'||has(batch.autoExpiryWasteQty)||has(batch.autoCloseWasteQty);
    const estimated=batch.finalExpiryWasteQty??batch.autoExpiryWasteQty??batch.autoCloseWasteQty;
    const waste=unconfirmed?(has(estimated)?estimated:batch.quantityWasted):(has(batch.quantityWasted)?batch.quantityWasted:estimated);
    if(unconfirmed)issues.push({date,type:'Disposal unconfirmed',name:batch.productName||'',staff:batch.createdByName||'—',detail:`Session ${number}, balance ${estimated??'unknown'}`});
    return `<tr><td>${s(batch.productName||'Product')}</td><td>${s(batch.qtyCooked??'—')}</td><td>${s(batch.timeOutOven||'—')}</td><td>${has(batch.coreTempC)?s(batch.coreTempC)+'°C':star(coreLimit+'°C')}</td>${hours.map(x=>'<td>'+x+'</td>').join('')}<td>${unconfirmed?star(has(waste)?waste:'—'):s(waste??'—')}</td><td>${s(batch.createdByName||'—')}</td></tr>`;
   }).join('');
   html.push(`<section class="nt-hot-session"><h3>${s(dispDate(date))} — Session ${number} (${s(first.timeOutOven||'—')})</h3>${table(['Product','Qty','Out oven','Core','H1','H2','H3','H4','Waste','Recorded by'],body)}</section>`);
  }
  if(noCook.length){if(batches.length)issues.push({date,type:'Cooking and no-cooking records coexist',name:'Initial cooking',staff:noCook.map(actualStaff).join(', '),detail:'Check whether no-cooking applies to a separate scheduled session.'});html.push(`<p class="nt-no-cook-day"><b>${s(dispDate(date))}</b> — No-cooking response recorded${batches.length?' (separate task; see exceptions)':''}: ${s(noCook.map(t=>t.noCookingReason||'reason not recorded').join('; '))} · ${s(noCook.map(actualStaff).join(', '))}</p>`)}
 }
 for(const task of data.tasks.filter(t=>!notDue(t)&&t.status!=='completed'&&t.status!=='cancelled'))issues.push({date:task.date,type:'Task not completed',name:task.taskName||task.hotFoodType||'',staff:assigned(task),detail:`${taskTime(task)} · ${task.status||'pending'}`});
 return {html:html.join('')||'<p>No hot-food activity recorded during this period.</p>',issues:distinctIssues(issues)};
}
function findRows(data,records,tasks){
 const rows=[];
 for(const b of data.batches)rows.push({date:b.date,type:'Hot Food production',detail:`${b.productName||''} · Qty ${b.qtyCooked??'NR'} · Core ${b.coreTempC??'NR'} · Waste ${b.quantityWasted??'NR'}`,staff:b.createdByName||'—',status:b.status||'Recorded',id:b.id});
 for(const c of data.checks)for(const r of c.readings||[])rows.push({date:c.date,type:'Hot Food holding',detail:`${r.productName||''} · ${r.temperatureC??'NR'}°C · ${c.actualReadingTime||''}`,staff:c.performedByName||'—',status:r.failed?'Issue':'Recorded',id:c.id});
 for(const r of records)rows.push({date:r.date,type:'Compliance '+(r.type||''),detail:(r.taskName||'')+' · '+JSON.stringify(r.result||{}),staff:r.completedByName||'—',status:r.result?.overall||'Recorded',id:r.taskId||r.id});
 for(const t of tasks.filter(t=>t.specialType==='compliance'||t.hotFood).filter(t=>t.status!=='completed'))rows.push({date:t.date,type:t.hotFood?'Hot Food task':'Compliance task',detail:t.taskName||'',staff:assigned(t),status:t.status||'Pending',id:t.id});
 return rows.sort((a,b)=>String(b.date).localeCompare(String(a.date)));
}
export function initReports({root}){
 if(!root)return;
 const $=q=>root.querySelector(q);
 let tab='hot',last=null,searchRows=[];
const first=mondayOf(todayISO());$('#ntReportsWeek').value=first;$('#ntReportsFrom').value=first;$('#ntReportsTo').value=sundayOf(first);$('#ntSearchFrom').value=first;$('#ntSearchTo').value=sundayOf(first);
 const reportNames={hot:'HotFood_Report',comp:'Compliance_Report',hotExceptions:'HotFood_Exceptions',compExceptions:'Compliance_Exceptions'};
 const dates=()=>({start:$('#ntReportsFrom').value,end:$('#ntReportsTo').value});
 function rangePreset(mode,anchor=$('#ntReportsFrom').value||first){
  const monthStart=anchor.slice(0,7)+'-01',start=mondayOf(anchor),d=new Date(anchor+'T12:00:00Z');
  if(mode==='custom')return;
  if(mode==='month'){const end=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).toISOString().slice(0,10);$('#ntReportsFrom').value=monthStart;$('#ntReportsTo').value=end}
  else{$('#ntReportsFrom').value=start;$('#ntReportsTo').value=datePlus(start,mode==='two'?13:6)}
 }
 function changePeriod(direction){
  const period=$('#ntReportsPeriod').value,{start,end}=dates();
  if(period==='month'){const d=new Date(start+'T12:00:00Z');d.setUTCMonth(d.getUTCMonth()+direction);rangePreset('month',d.toISOString().slice(0,10))}
  else{const count=period==='two'?14:period==='week'?7:dateDays(start,end).length;$('#ntReportsFrom').value=datePlus(start,count*direction);$('#ntReportsTo').value=datePlus(end,count*direction)}
  load();
 }
 $('#ntReportsPeriod').onchange=()=>{rangePreset($('#ntReportsPeriod').value);load()};
 for(const id of ['#ntReportsFrom','#ntReportsTo'])$(id).onchange=()=>{$('#ntReportsPeriod').value='custom'};
 function render(){if(!last||tab==='search')return;const weekly=dateDays(last.start,last.end).length===7;const spec={
  hot:[weekly?'Hot Food Weekly Production & Temperature Control':'Hot Food Production & Temperature Control',last.h.html],
  comp:[weekly?'Weekly Compliance Record':'Compliance Record',last.c.html],
  hotExceptions:[weekly?'Hot Food Weekly Exception Report':'Hot Food Exception Report',issuesTable(last.h.issues)],
  compExceptions:[weekly?'Compliance Weekly Exception Report':'Compliance Exception Report',issuesTable(last.c.issues)]
 }[tab];if(!spec)return;$('#ntReportsPreview').innerHTML=paper(spec[0],last.start,last.end,spec[1]);$('#ntReportsCount').textContent=`${last.data.batches.length} cooking records · ${last.records.length} compliance records · ${last.h.issues.length+last.c.issues.length} exceptions`}
async function load(){
  const {start,end}=dates();if(!start||!end||start>end){showToast('Select a valid report period.','warning');return}
  if(dateDays(start,end).length>93){showToast('Choose up to 93 days per report.','warning');return}
  $('#ntReportsStatus').textContent='Loading records…';$('#ntReportsLoad').disabled=true;
  try{
   const [data,records,tasks,hcfg,ccfg]=await Promise.all([getHotFoodComplianceData(start,end),getComplianceRecords(start,end),getTasksInRange(start,end),getHotFoodConfig(),getComplianceConfig()]);
   last={start,end,data,records,h:hotReport(data,hcfg,start,end),c:complianceReport(records,tasks,ccfg,start,end)};
   $('#ntReportsStatus').textContent=`Loaded ${start} to ${end}`;render();
  }catch(e){$('#ntReportsStatus').textContent='Could not load reports: '+(e.message||e);showToast('Could not load report records.','error')}
  finally{$('#ntReportsLoad').disabled=false}
 }
 function switchTab(next){tab=next;root.querySelectorAll('[data-nt-report]').forEach(b=>{b.classList.toggle('active',b.dataset.ntReport===tab);b.setAttribute('aria-pressed',String(b.dataset.ntReport===tab))});$('#ntReportsPreview').hidden=tab==='search';$('#ntReportSearchPanel').hidden=tab!=='search';if(tab!=='search'){if(last)render();else load()}}
 async function search(){const from=$('#ntSearchFrom').value,to=$('#ntSearchTo').value;if(!from||!to||from>to){showToast('Choose a valid date range.','warning');return}const length=Math.round((new Date(to)-new Date(from))/86400000)+1;if(length>93){showToast('Search up to 93 days at a time.','warning');return}$('#ntSearchResults').textContent='Searching…';try{const [data,records,tasks]=await Promise.all([getHotFoodComplianceData(from,to),getComplianceRecords(from,to),getTasksInRange(from,to)]);searchRows=findRows(data,records,tasks);filterSearch()}catch(e){$('#ntSearchResults').textContent='Search failed: '+(e.message||e)}}
 function filterSearch(){const text=key($('#ntSearchText').value),staff=key($('#ntSearchStaff').value),kind=key($('#ntSearchKind').value),status=key($('#ntSearchStatus').value);const found=searchRows.filter(r=>(!text||key(`${r.date} ${r.type} ${r.detail} ${r.id}`).includes(text))&&(!staff||key(r.staff).includes(staff))&&(!kind||key(r.type).includes(kind))&&(!status||key(r.status).includes(status)));$('#ntSearchResults').innerHTML=`<p>${found.length} matching records</p>`+table(['Date','Type','Details','Staff','Status','Record ID'],found.slice(0,600).map(r=>`<tr><td>${s(r.date)}</td><td>${s(r.type)}</td><td class="nt-search-detail">${s(r.detail)}</td><td>${s(r.staff)}</td><td>${s(r.status)}</td><td>${s(r.id)}</td></tr>`).join(''),'No matching records')}
 root.querySelectorAll('[data-nt-report]').forEach(b=>b.addEventListener('click',()=>switchTab(b.dataset.ntReport)));
 $('#ntReportsLoad').onclick=load;
$('#ntReportsPrevious').onclick=()=>changePeriod(-1);
 $('#ntReportsNext').onclick=()=>changePeriod(1);
 $('#ntReportsPrint').onclick=()=>{
  if(!last||tab==='search'){showToast('Generate a report first.','warning');return}
  const filename=`NorthTerrace_${reportNames[tab]}_${last.start}_to_${last.end}`,popup=window.open('','_blank');
  if(!popup){showToast('Allow pop-ups to print or save PDF.','warning');return}
  popup.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${s(filename)}</title><style>@page{size:A4 landscape;margin:9mm}body{font:9px Arial;color:#111;margin:0}table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{border:1px solid #888;padding:3px;vertical-align:top;overflow-wrap:anywhere}th{background:#eee}.nt-paper-header{text-align:center;margin-bottom:6px}.nt-paper-header h2{font-size:16px}.nt-check-block,.nt-hot-session{break-inside:avoid;margin-bottom:5px}.nt-paper-group{font-weight:bold;background:#eee}.nt-paper-attribution{font-size:8px;background:#f8f8f8}.nt-paper-legend{font-size:7px;margin:3px 0 6px;break-inside:avoid}.nt-report-reference{white-space:nowrap;display:inline}.nt-report-reference sup{font-size:7px;line-height:1;vertical-align:super}.nt-paper-attribution td{white-space:normal;font-weight:600}.nt-report-period h3{font-size:12px;margin:6px 0}.nt-no-cook-day{font-size:10px}</style></head><body>${$('#ntReportsPreview').innerHTML}</body></html>`);
  popup.document.close();popup.onload=()=>{popup.document.title=filename;popup.print()};
 };
 $('#ntSearchGo').onclick=search;['#ntSearchText','#ntSearchStaff','#ntSearchKind','#ntSearchStatus'].forEach(q=>$(q).addEventListener('input',()=>{if(searchRows.length)filterSearch()}));
 document.querySelector('button[data-section="reports"]')?.addEventListener('click',()=>{if(!last)load()});
}
