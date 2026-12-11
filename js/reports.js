import {getTasksInRange,todayISO} from './store.js';
import {getHotFoodComplianceData,getHotFoodConfig,mondayOf,sundayOf} from './hot-food-store.js';
import {getComplianceRecords,getComplianceConfig} from './special-tasks.js';
import {escapeHtml as esc,showToast} from './ui.js';
// V4.5.19 — Manager-only, read-only weekly reports. Starred values are NOT measurements.
const key=v=>String(v??'').toLowerCase().trim();
const has=v=>v!==undefined&&v!==null&&v!=='';
const s=v=>esc(String(v??''));
const star=v=>`<span class="nt-report-reference">${s(v)}<sup>*</sup></span>`;
const datePlus=(v,n)=>{const d=new Date(v+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
const weekDays=a=>Array.from({length:7},(_,i)=>datePlus(a,i));
const dispDate=v=>new Date(v+'T12:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'short',weekday:'short'});
const actualStaff=r=>r?.completedByName||r?.performedByName||r?.createdByName||'—';
const assigned=r=>r?.assignedName||r?.originalAssignedName||'—';
const legend='* Configured reference value or system-derived estimate, not an actual measurement, staff check or confirmed disposal. See the corresponding Exception Report.';
function table(headers,body,empty='No records'){return `<div class="nt-paper-scroll"><table class="nt-paper-table"><thead><tr>${headers.map(x=>`<th>${s(x)}</th>`).join('')}</tr></thead><tbody>${body||`<tr><td colspan="${headers.length}">${s(empty)}</td></tr>`}</tbody></table></div>`}
function paper(title,start,end,body){return `<article class="nt-report-paper"><header class="nt-paper-header"><strong>NORTH TERRACE SERVICE STATION · COUNTRYCHOICE</strong><h2>${s(title)}</h2><div>${s(start)} to ${s(end)}</div></header>${body}<footer class="nt-paper-legend">${legend}</footer></article>`}
function issuesTable(rows){return table(['Date','Issue','Check / Product','Staff','Details'],rows.sort((a,b)=>a.date.localeCompare(b.date)).map(r=>`<tr><td>${s(r.date)}</td><td>${s(r.type)}</td><td>${s(r.name)}</td><td>${s(r.staff)}</td><td>${s(r.detail)}</td></tr>`).join(''),'No exceptions found in the saved records')}
function complianceReport(records,tasks,cfg,start){
 const issues=[],groups=new Map(),byId=new Map(records.map(r=>[r.taskId||r.id,r])),dayList=weekDays(start);
 const sourceTasks=tasks.filter(t=>t.specialType==='compliance'||t.reportCategory==='Temperature Log');
 for(const t of sourceTasks){const r=byId.get(t.id),type=t.complianceType||r?.type||'custom',group=type+'|'+(t.complianceRuleId||type)+'|'+(t.sourceTime||'');if(!groups.has(group))groups.set(group,[]);groups.get(group).push({t,r});}
 for(const r of records){if(sourceTasks.some(t=>t.id===(r.taskId||r.id)))continue;const group=(r.type||'custom')+'|'+(r.taskName||'Historic')+'|';if(!groups.has(group))groups.set(group,[]);groups.get(group).push({t:{date:r.date,taskName:r.taskName},r});}
 const content=[];
 for(const [group,pairs] of [...groups].sort((a,b)=>a[0].localeCompare(b[0]))){
  const type=group.split('|')[0],title=pairs[0].t.taskName||pairs[0].r?.taskName||type;
  const byDay=new Map();for(const item of pairs){const a=byDay.get(item.t.date)||[];a.push(item);byDay.set(item.t.date,a)}
  const cell=render=>dayList.map(day=>`<td>${(byDay.get(day)||[]).map(render).join('<br>')||'·'}</td>`).join('');
  let body=`<tr class="nt-paper-group"><td colspan="8">${s(title)} — ${s(type.replaceAll('_',' '))}</td></tr>`;
  if(type==='temperature'){
   const points=new Map((cfg.tempPoints||[]).map(p=>[p.id,p]));
   for(const item of pairs)for(const r of item.r?.result?.temperatures||[])if(!points.has(r.id))points.set(r.id,{id:r.id,name:r.id});
   for(const [id,p] of points){body+=`<tr><td>${s(p.name||id)} (°C)</td>${cell(({t,r})=>{const reading=(r?.result?.temperatures||[]).find(x=>x.id===id);if(!reading||!has(reading.reading)){issues.push({date:t.date,type:'Temperature not recorded',name:title,staff:assigned(t),detail:p.name||id});return star(has(p.limit)?p.limit:'NR')}if(reading.outOfRange)issues.push({date:t.date,type:'Temperature outside limit',name:title,staff:actualStaff(r),detail:`${p.name||id}: ${reading.reading}°C, recheck ${has(reading.recheck)?reading.recheck:'not recorded'}`});return `${s(reading.reading)}${has(reading.recheck)?' / '+s(reading.recheck):''}`})}</tr>`}
  }else{
   const items=[];
   for(const {r} of pairs)for(const item of r?.result?.checks||[]){if(item.item&&!items.includes(item.item))items.push(item.item)}
   if(!items.length)items.push(...(pairs[0].t.checklistSnapshot||(type==='daily'?cfg.dailyItems:type==='weekly'?cfg.weeklyItems:type==='sfbb_open'?cfg.sfbbOpening:type==='sfbb_close'?cfg.sfbbClosing:[])||[]));
   for(const item of items){body+=`<tr><td>${s(item)}</td>${cell(({t,r})=>{const answer=(r?.result?.checks||[]).find(x=>x.item===item);if(!answer){issues.push({date:t.date,type:'Checklist not recorded',name:title,staff:assigned(t),detail:item});return star('OK')}if(answer.status==='issue')issues.push({date:t.date,type:'Checklist issue',name:title,staff:actualStaff(r),detail:item});return s(answer.status==='ok'?'OK':answer.status==='issue'?'Issue':answer.status)})}</tr>`}
   if(!items.length)body+=`<tr><td>Result</td>${cell(({t,r})=>r?s(r.result?.overall||'Recorded'):star('OK'))}</tr>`;
  }
  body+=`<tr class="nt-paper-attribution"><td>Recorded by / time</td>${cell(({t,r})=>r?`${s(actualStaff(r))}<br>${s(r.completedAt?.toDate?.()?.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})||t.completedAt?.toDate?.()?.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})||'—')}`:star('—'))}</tr>`;
  for(const {t,r} of pairs)if(!r)issues.push({date:t.date,type:'Task not submitted',name:title,staff:assigned(t),detail:`Scheduled ${t.sourceTime||'—'}, status ${t.status||'pending'}`});
  content.push(`<section class="nt-check-block">${table(['Check',...dayList.map(dispDate)],body)}</section>`);
 }
 return {html:content.join('')||'<p>No compliance records or scheduled checks were found.</p>',issues}
}
function hotReport(data,cfg,start){
 const issues=[],html=[],holdLimit=Number(cfg.holdingPassC||63),coreLimit=Number(cfg.corePassC||75);
 for(const date of weekDays(start)){
  const batches=data.batches.filter(b=>b.date===date),checks=data.checks.filter(c=>c.date===date),groups=new Map();
  for(const b of batches){const k=b.sessionId||b.timeOutOven||b.id;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(b)}
  for(const [session,bs] of groups){
   const body=bs.map(b=>{
    const readings=checks.filter(c=>c.hotFoodSessionId===b.sessionId||!b.sessionId).flatMap(c=>(c.readings||[]).filter(r=>r.productId===b.productId).map(r=>({c,r})));
    const clockMins=v=>{const [h,m]=String(v||'').split(':').map(Number);return Number.isFinite(h)?h*60+(m||0):null};
    const cookMins=clockMins(b.timeOutOven),hours=[1,2,3,4].map(hour=>{
     const reading=readings.find(({c})=>{const minutes=clockMins(c.actualReadingTime||c.scheduledTimes?.[0]);return cookMins!==null&&minutes!==null&&Math.abs(minutes-cookMins-hour*60)<35});
     if(!reading||!has(reading.r.temperatureC)){issues.push({date,type:'Holding reading not recorded',name:b.productName||'',staff:b.createdByName||'—',detail:`Hour ${hour} · session ${session}`});return star(holdLimit+'°C')}
     const value=Number(reading.r.temperatureC);if(value<holdLimit)issues.push({date,type:'Low holding temperature',name:b.productName||'',staff:reading.c.performedByName||'—',detail:`Hour ${hour}: ${value}°C`});
     return s(value)+'°C';
    });
    if(!has(b.coreTempC))issues.push({date,type:'Core reading not recorded',name:b.productName||'',staff:b.createdByName||'—',detail:String(session)});
    else if(Number(b.coreTempC)<coreLimit)issues.push({date,type:'Low cooking temperature',name:b.productName||'',staff:b.createdByName||'—',detail:b.coreTempC+'°C'});
    const unconfirmed=b.disposalConfirmed===false||b.closeReason==='expiry_waste_pending_disposal'||has(b.autoCloseWasteQty);
    if(unconfirmed)issues.push({date,type:'Disposal not confirmed',name:b.productName||'',staff:b.createdByName||'—',detail:'Unconfirmed stock balance: '+(b.autoCloseWasteQty??b.finalExpiryWasteQty??b.quantityWasted??'unknown')});
    const waste=b.quantityWasted??b.autoCloseWasteQty??'—';
    return `<tr><td>${s(b.productName||'Product')}</td><td>${s(b.qtyCooked??'—')}</td><td>${s(b.timeOutOven||'—')}</td><td>${has(b.coreTempC)?s(b.coreTempC)+'°C':star(coreLimit+'°C')}</td>${hours.map(x=>'<td>'+x+'</td>').join('')}<td>${unconfirmed?star(waste):s(waste)}</td><td>${s(b.createdByName||'—')}</td></tr>`;
   }).join('');
   html.push(`<section class="nt-hot-session"><h3>${s(dispDate(date))} · ${s(date)} · Session ${s(String(session).slice(-12))}</h3>${table(['Product','Qty','Out oven','Core','H1','H2','H3','H4','Waste','Recorded by'],body)}</section>`);
  }
  for(const task of data.tasks.filter(t=>t.date===date&&t.hotFoodResult==='no_cooking'))html.push(`<p><b>${s(dispDate(date))}:</b> No cooking required — ${s(task.noCookingReason||'reason not recorded')} · ${s(task.completedByName||'—')}</p>`);
 }
 for(const t of data.tasks.filter(t=>t.status!=='completed'&&t.status!=='cancelled'))issues.push({date:t.date,type:'Task not completed',name:t.taskName||t.hotFoodType||'',staff:assigned(t),detail:`${t.sourceTime||''} · ${t.status||'pending'}`});
 return {html:html.join('')||'<p>No hot-food activity was recorded during this week.</p>',issues}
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
 const first=mondayOf(todayISO());$('#ntReportsWeek').value=first;$('#ntSearchFrom').value=first;$('#ntSearchTo').value=sundayOf(first);
 function render(){if(!last||tab==='search')return;const spec={
  hot:['Hot Food Weekly Production & Temperature Control',last.h.html],
  comp:['Weekly Compliance Record',last.c.html],
  hotExceptions:['Hot Food Weekly Exception Report',issuesTable(last.h.issues)],
  compExceptions:['Compliance Weekly Exception Report',issuesTable(last.c.issues)]
 }[tab];if(!spec)return;$('#ntReportsPreview').innerHTML=paper(spec[0],last.start,last.end,spec[1]);$('#ntReportsCount').textContent=`${last.data.batches.length} cooking records · ${last.records.length} compliance records · ${last.h.issues.length+last.c.issues.length} exceptions`}
 async function load(){const start=mondayOf($('#ntReportsWeek').value||todayISO()),end=sundayOf(start);$('#ntReportsWeek').value=start;$('#ntReportsStatus').textContent='Loading records…';$('#ntReportsLoad').disabled=true;try{
  const [data,records,tasks,hcfg,ccfg]=await Promise.all([getHotFoodComplianceData(start,end),getComplianceRecords(start,end),getTasksInRange(start,end),getHotFoodConfig(),getComplianceConfig()]);
  last={start,end,data,records,h:hotReport(data,hcfg,start),c:complianceReport(records,tasks,ccfg,start)};$('#ntReportsStatus').textContent=`Loaded ${start} to ${end}`;render();
 }catch(e){$('#ntReportsStatus').textContent='Could not load reports: '+(e.message||e);showToast('Could not load report records.','error')}finally{$('#ntReportsLoad').disabled=false}}
 function switchTab(next){tab=next;root.querySelectorAll('[data-nt-report]').forEach(b=>{b.classList.toggle('active',b.dataset.ntReport===tab);b.setAttribute('aria-pressed',String(b.dataset.ntReport===tab))});$('#ntReportsPreview').hidden=tab==='search';$('#ntReportSearchPanel').hidden=tab!=='search';if(tab!=='search'){if(last)render();else load()}}
 async function search(){const from=$('#ntSearchFrom').value,to=$('#ntSearchTo').value;if(!from||!to||from>to){showToast('Choose a valid date range.','warning');return}const length=Math.round((new Date(to)-new Date(from))/86400000)+1;if(length>93){showToast('Search up to 93 days at a time.','warning');return}$('#ntSearchResults').textContent='Searching…';try{const [data,records,tasks]=await Promise.all([getHotFoodComplianceData(from,to),getComplianceRecords(from,to),getTasksInRange(from,to)]);searchRows=findRows(data,records,tasks);filterSearch()}catch(e){$('#ntSearchResults').textContent='Search failed: '+(e.message||e)}}
 function filterSearch(){const text=key($('#ntSearchText').value),staff=key($('#ntSearchStaff').value),kind=key($('#ntSearchKind').value),status=key($('#ntSearchStatus').value);const found=searchRows.filter(r=>(!text||key(`${r.date} ${r.type} ${r.detail} ${r.id}`).includes(text))&&(!staff||key(r.staff).includes(staff))&&(!kind||key(r.type).includes(kind))&&(!status||key(r.status).includes(status)));$('#ntSearchResults').innerHTML=`<p>${found.length} matching records</p>`+table(['Date','Type','Details','Staff','Status','Record ID'],found.slice(0,600).map(r=>`<tr><td>${s(r.date)}</td><td>${s(r.type)}</td><td class="nt-search-detail">${s(r.detail)}</td><td>${s(r.staff)}</td><td>${s(r.status)}</td><td>${s(r.id)}</td></tr>`).join(''),'No matching records')}
 root.querySelectorAll('[data-nt-report]').forEach(b=>b.addEventListener('click',()=>switchTab(b.dataset.ntReport)));
 $('#ntReportsLoad').onclick=load;
 $('#ntReportsPrevious').onclick=()=>{$('#ntReportsWeek').value=datePlus(mondayOf($('#ntReportsWeek').value),-7);load()};
 $('#ntReportsNext').onclick=()=>{$('#ntReportsWeek').value=datePlus(mondayOf($('#ntReportsWeek').value),7);load()};
 $('#ntReportsPrint').onclick=()=>{if(!last||tab==='search'){showToast('Load a weekly report first.','warning');return}const popup=window.open('','_blank');if(!popup){showToast('Allow pop-ups to save PDF.','warning');return}
  popup.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>North Terrace Weekly Report</title><style>@page{size:A4 landscape;margin:9mm}body{font:9px Arial;color:#111}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{border:1px solid #888;padding:3px;overflow-wrap:anywhere;vertical-align:top}th{background:#eee}.nt-paper-header{text-align:center;margin-bottom:10px}.nt-paper-header h2{font-size:16px}.nt-check-block,.nt-hot-session{break-inside:avoid;margin-bottom:12px}.nt-paper-group{font-weight:bold;background:#eee}.nt-paper-attribution{font-size:8px;background:#f8f8f8}.nt-paper-legend{font-size:8px;margin-top:10px}.nt-report-reference sup{font-size:7px}</style></head><body>${$('#ntReportsPreview').innerHTML}</body></html>`);popup.document.close();popup.onload=()=>popup.print();
 };
 $('#ntSearchGo').onclick=search;['#ntSearchText','#ntSearchStaff','#ntSearchKind','#ntSearchStatus'].forEach(q=>$(q).addEventListener('input',()=>{if(searchRows.length)filterSearch()}));
 document.querySelector('button[data-section="reports"]')?.addEventListener('click',()=>{if(!last)load()});
}
