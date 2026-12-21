(function(root){
  'use strict';

  const DAY_MS = 86400000;
  const toDay = iso => Math.floor(Date.UTC(Number(iso.slice(0,4)), Number(iso.slice(5,7)) - 1, Number(iso.slice(8,10))) / DAY_MS);
  const toIso = day => new Date(day * DAY_MS).toISOString().slice(0,10);
  const addDays = (iso, amount) => toIso(toDay(iso) + amount);
  const numberValue = value => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };

  function datesBetween(start, end){
    if(!start || !end || toDay(end) < toDay(start)) return [];
    const days = [];
    for(let day = toDay(start); day <= toDay(end); day++) days.push(toIso(day));
    return days;
  }

  function mondayOf(iso){
    const day = toDay(iso);
    const weekday = ((day + 3) % 7 + 7) % 7;
    return toIso(day - weekday);
  }

  function buildDailyLoad(resources, assignments, rangeStart, rangeEnd){
    const resourceMap = new Map(resources.map(resource => [String(resource.id), resource]));
    const load = new Map();
    assignments.forEach(assignment=>{
      const resourceId = String(assignment.resource_id || '');
      if(!resourceMap.has(resourceId) || assignment.status === 'Cancelled') return;
      const start = assignment.start_date > rangeStart ? assignment.start_date : rangeStart;
      const end = assignment.end_date < rangeEnd ? assignment.end_date : rangeEnd;
      datesBetween(start, end).forEach(date=>{
        const key = resourceId + '|' + date;
        const entry = load.get(key) || {resourceId, date, quantity:0, assignments:[]};
        entry.quantity += numberValue(assignment.planned_qty);
        entry.assignments.push(assignment);
        load.set(key, entry);
      });
    });
    return load;
  }

  function summarizeByWeek(resources, assignments, rangeStart, rangeEnd){
    const loads = buildDailyLoad(resources, assignments, rangeStart, rangeEnd);
    const weeks = [];
    for(let start = mondayOf(rangeStart); start <= rangeEnd; start = addDays(start, 7)){
      weeks.push({start, end:addDays(start, 6), label:new Intl.DateTimeFormat('en', {day:'2-digit',month:'short'}).format(new Date(start + 'T00:00:00Z'))});
    }
    return {
      weeks,
      rows:resources.map(resource=>{
        const resourceId = String(resource.id);
        const capacity = numberValue(resource.capacity);
        const values = weeks.map(week=>{
          const dates = datesBetween(week.start > rangeStart ? week.start : rangeStart, week.end < rangeEnd ? week.end : rangeEnd);
          const dailyLoads = dates.map(date=>loads.get(resourceId + '|' + date));
          const peak = dailyLoads.length ? Math.max(...dailyLoads.map(day=>day?.quantity ?? 0)) : 0;
          const overloadDays = capacity > 0 ? dailyLoads.filter(day=>day && day.quantity > capacity + 1e-9) : [];
          return {week, peak, capacity, overloaded:overloadDays.length > 0, overloadDays};
        });
        return {resource, values};
      })
    };
  }

  function buildOverloadTimeline(value, rangeStart, rangeEnd){
    const start = value.week.start > rangeStart ? value.week.start : rangeStart;
    const end = value.week.end < rangeEnd ? value.week.end : rangeEnd;
    const dates = datesBetween(start,end);
    const overloadDates = new Set(value.overloadDays.map(day=>day.date));
    const rows = new Map();
    value.overloadDays.forEach(day=>day.assignments.forEach(item=>{
      const code = item.task_code?.trim();
      const key = code ? 'task:' + code : 'assignment:' + item.id;
      const name = item.activity_name || code || '-';
      const row = rows.get(key) || {label:code && code !== name ? `${name} (${code})` : name, activeDates:new Set()};
      dates.forEach(date=>{
        if(date >= item.start_date && date <= item.end_date) row.activeDates.add(date);
      });
      rows.set(key,row);
    }));
    return {days:dates.map(date=>({date,overloaded:overloadDates.has(date)})), rows:[...rows.values()]};
  }

  function detectTaskDates(task){
    const read = (...keys) => keys.map(key => task[key]).find(value => value != null && value !== '') || '';
    return {
      code:String(read('task_code','code','id')),
      name:String(read('task_name','name','activity_name','activity')),
      start:String(read('start_date','planned_start','forecast_start_date','start')).slice(0,10),
      end:String(read('end_date','planned_end','forecast_end_date','finish')).slice(0,10)
    };
  }

  function linkedAssignmentDateUpdates(assignments, tasks, mode){
    const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value);
    const day = value => String(value || '').slice(0,10);
    const byCode = new Map(tasks.map(task => [String(task.task_code || '').trim(), task]));
    const result = {updates:[], unchanged:0, skipped:0, missing:[], invalid:[]};
    assignments.forEach(item=>{
      const code = String(item.task_code || '').trim();
      if(!code) return;
      if(item.status === 'Cancelled' || item.status === 'Completed'){ result.skipped++; return; }
      const task = byCode.get(code);
      if(!task){ result.missing.push(code); return; }
      const forecast = mode === 'forecast';
      let start = day(forecast && task.forecast_start_date || task.start_date);
      let end = day(forecast && task.forecast_end_date || task.end_date);
      if(!start && isDate(end)) start = end;
      if(!end && isDate(start)) end = start;
      if(!isDate(start) || !isDate(end) || end < start){ result.invalid.push(code); return; }
      if(item.start_date === start && item.end_date === end){ result.unchanged++; return; }
      result.updates.push({id:item.id, task_code:code, start_date:start, end_date:end, from:{start_date:item.start_date, end_date:item.end_date}});
    });
    result.missing = [...new Set(result.missing)];
    result.invalid = [...new Set(result.invalid)];
    return result;
  }

  const RESOURCE_TYPES = ['Labor','Equipment','Subcontractor','Material'];
  const ASSIGNMENT_STATUSES = ['Planned','Committed','Active','Completed','Cancelled'];
  const normalizeHeader = value => String(value == null ? '' : value).trim().toLowerCase().replace(/[^a-z0-9ก-๙]/g,'');
  const importValue = (row, ...headers) => {
    const expected = new Set(headers.map(normalizeHeader));
    const key = Object.keys(row).find(key => expected.has(normalizeHeader(key)));
    return key === undefined ? '' : row[key];
  };
  const hasRowValue = row => Object.values(row).some(value => value != null && String(value).trim() !== '');
  const importAction = value => /^(delete|remove|ลบ)$/i.test(String(value == null ? '' : value).trim()) ? 'DELETE' : 'SAVE';
  const importBoolean = (value, fallback) => {
    if(value === true || value === false) return value;
    const text = String(value == null ? '' : value).trim().toLowerCase();
    if(!text) return fallback;
    if(['true','yes','y','1','ใช่','active'].includes(text)) return true;
    if(['false','no','n','0','ไม่','inactive'].includes(text)) return false;
    throw new Error('Active ต้องเป็น Yes/No, TRUE/FALSE หรือ 1/0');
  };
  const importDate = value => {
    if(value instanceof Date && !Number.isNaN(value.getTime())){
      return [value.getFullYear(), String(value.getMonth()+1).padStart(2,'0'), String(value.getDate()).padStart(2,'0')].join('-');
    }
    const text = String(value == null ? '' : value).trim();
    if(!text) return '';
    const iso = text.slice(0,10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(toDay(iso)) || toIso(toDay(iso)) !== iso) throw new Error('วันที่ต้องอยู่ในรูปแบบ YYYY-MM-DD ที่ถูกต้อง');
    return iso;
  };
  const positiveNumber = (value, field, fallback) => {
    const raw = value === '' || value == null ? fallback : Number(value);
    if(!Number.isFinite(raw) || raw <= 0) throw new Error(field + ' ต้องมากกว่า 0');
    return raw;
  };
  const nonNegativeNumber = (value, field, fallback) => {
    const raw = value === '' || value == null ? fallback : Number(value);
    if(!Number.isFinite(raw) || raw < 0) throw new Error(field + ' ต้องไม่ติดลบ');
    return raw;
  };
  function parseResourceImportRows(rows){
    return rows.filter(hasRowValue).map((row,index)=>{
      try{
        const action = importAction(importValue(row,'action'));
        const id = String(importValue(row,'id') || '').trim();
        const resource_code = String(importValue(row,'resource code','resource_code','code') || '').trim();
        if(action === 'DELETE'){
          if(!id && !resource_code) throw new Error('ระบุ ID หรือ Resource Code ที่จะลบ');
          return {action,id,resource_code};
        }
        const name = String(importValue(row,'name','resource name') || '').trim();
        const resource_type = String(importValue(row,'type','resource type','resource_type') || 'Labor').trim();
        if(!resource_code || !name) throw new Error('ต้องระบุ Resource Code และ Name');
        if(!RESOURCE_TYPES.includes(resource_type)) throw new Error('Type ต้องเป็น ' + RESOURCE_TYPES.join(', '));
        return {
          action,id,resource_code,name,resource_type,
          capacity:positiveNumber(importValue(row,'capacity/day','capacity','capacity per day'), 'Capacity', 1),
          unit:String(importValue(row,'unit') || 'person').trim(),
          daily_cost:nonNegativeNumber(importValue(row,'cost/day','daily cost','daily_cost'), 'Cost/Day', 0),
          is_active:importBoolean(importValue(row,'active','is active','is_active'),true),
          sort_order:Math.trunc(nonNegativeNumber(importValue(row,'sort order','sort_order'), 'Sort Order', 0)),
          notes:String(importValue(row,'notes') || '').trim() || null
        };
      }catch(error){
        throw new Error('Resources แถว ' + (index+2) + ': ' + error.message);
      }
    });
  }
  function parseAssignmentImportRows(rows){
    return rows.filter(hasRowValue).map((row,index)=>{
      try{
        const action = importAction(importValue(row,'action'));
        const id = String(importValue(row,'id') || '').trim();
        const resource_code = String(importValue(row,'resource code','resource_code') || '').trim();
        const task_code = String(importValue(row,'task code','task_code') || '').trim() || null;
        const activity_name = String(importValue(row,'activity name','activity_name','activity') || '').trim();
        const seqRaw = importValue(row,'seq','period','segment','ช่วง','ช่วงที่');
        let seq = null;
        if(seqRaw !== '' && seqRaw != null){
          seq = Number(seqRaw);
          if(!Number.isInteger(seq) || seq < 1) throw new Error('Seq ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
        }
        if(action === 'DELETE'){
          if(!id && !(resource_code && (task_code || activity_name))) throw new Error('ต้องระบุ Resource Code และ Task Code (หรือ Activity Name) ของ Assignment ที่จะลบ');
          return {action,id,resource_code,task_code,activity_name,seq};
        }
        const start_date = importDate(importValue(row,'start date','start_date','start'));
        const end_date = importDate(importValue(row,'end date','end_date','end'));
        const status = String(importValue(row,'status') || 'Planned').trim();
        if(!resource_code || !activity_name || !start_date || !end_date) throw new Error('ต้องระบุ Resource Code, Activity Name, Start Date และ End Date');
        if(end_date < start_date) throw new Error('End Date ต้องไม่น้อยกว่า Start Date');
        if(!ASSIGNMENT_STATUSES.includes(status)) throw new Error('Status ต้องเป็น ' + ASSIGNMENT_STATUSES.join(', '));
        return {
          action,id,resource_code,task_code,seq,
          activity_name,start_date,end_date,
          planned_qty:positiveNumber(importValue(row,'quantity/day','qty/day','planned qty','planned_qty'), 'Quantity/Day', 1),
          status,notes:String(importValue(row,'notes') || '').trim() || null
        };
      }catch(error){
        throw new Error('Assignments แถว ' + (index+2) + ': ' + error.message);
      }
    });
  }
  const assignmentKey = (resourceCode, taskCode, activityName) =>
    String(resourceCode || '').trim() + '|' + (String(taskCode || '').trim() ? 'T:' + String(taskCode).trim() : 'A:' + String(activityName || '').trim());
  const assignmentKeyLabel = row => row.resource_code + ' / ' + (row.task_code || row.activity_name) + (row.seq ? ' / Seq ' + row.seq : '');
  // Assignment ที่ใช้ Resource + Task เดียวกันได้หลายช่วง — Seq คือลำดับช่วงเรียงตาม Start Date (ไม่ได้เก็บในฐานข้อมูล)
  const compareAssignmentPeriods = (a, b) =>
    String(a.start_date || '').localeCompare(String(b.start_date || '')) ||
    String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
    String(a.id || '').localeCompare(String(b.id || ''));
  function assignmentSeqMap(assignments, resources){
    const codeById = new Map(resources.map(row=>[String(row.id), row.resource_code]));
    const groups = new Map();
    assignments.forEach(row=>{
      const key = assignmentKey(codeById.get(String(row.resource_id)), row.task_code, row.activity_name);
      if(!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    });
    const seqById = new Map(), countByKey = new Map();
    groups.forEach((rows,key)=>{
      rows.slice().sort(compareAssignmentPeriods).forEach((row,index)=>seqById.set(String(row.id), index + 1));
      countByKey.set(key, rows.length);
    });
    return {seqById, countByKey, groups};
  }
  // Excel ไม่มี UUID แล้ว — จับคู่ Assignment เดิมด้วย Resource Code + Task Code (หรือ Activity Name) + Seq
  function resolveAssignmentImportIds(rows, assignments, resources){
    const {groups} = assignmentSeqMap(assignments, resources);
    const sortedGroups = new Map([...groups].map(([key,list])=>[key, list.slice().sort(compareAssignmentPeriods)]));
    const autoSeqByKey = new Map();
    const usedSeqs = new Map();
    return rows.map(row=>{
      if(row.id) return row;
      const key = assignmentKey(row.resource_code, row.task_code, row.activity_name);
      const existing = sortedGroups.get(key) || [];
      let seq = row.seq;
      if(!seq){
        if(existing.length > 1) throw new Error('มี Assignment ' + assignmentKeyLabel(row) + ' ' + existing.length + ' ช่วงในระบบ — กรุณาระบุ Seq (1-' + existing.length + ')');
        seq = (autoSeqByKey.get(key) || 0) + 1;
        autoSeqByKey.set(key, seq);
      }
      const resolvedRow = {...row, seq};
      if(!usedSeqs.has(key)) usedSeqs.set(key, new Set());
      if(usedSeqs.get(key).has(seq)) throw new Error('Assignment ซ้ำในไฟล์: ' + assignmentKeyLabel(resolvedRow));
      usedSeqs.get(key).add(seq);
      const match = existing[seq - 1];
      if(match) return {...resolvedRow, id:String(match.id)};
      if(row.action === 'DELETE') throw new Error('ไม่พบ Assignment ที่ต้องการลบ: ' + assignmentKeyLabel(resolvedRow));
      return resolvedRow;
    });
  }

  const CSS = `
    .rp-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}.rp-head h2{margin:0;color:var(--charcoal);font-size:21px}.rp-head p{margin:4px 0 0;color:var(--muted);font-size:12px}
    .rp-actions,.rp-toolbar{display:flex;gap:8px;align-items:end;flex-wrap:wrap}.rp-btn{border:1px solid var(--line);background:#fff;color:var(--charcoal);border-radius:7px;padding:8px 11px;font:700 12px var(--body);cursor:pointer}.rp-btn.primary{background:var(--amber-deep);border-color:var(--amber-deep);color:#fff}.rp-btn.danger{color:var(--danger);border-color:#FCA5A5;background:#FFF7F7}.rp-btn:disabled{opacity:.45;cursor:not-allowed}
    .rp-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:14px}.rp-kpi{background:#fff;border:1px solid var(--line);border-radius:9px;padding:12px}.rp-kpi b{display:block;font:800 23px var(--mono);color:var(--charcoal)}.rp-kpi span{display:block;margin-top:3px;font-size:11px;color:var(--muted)}.rp-kpi.alert b{color:var(--danger)}
    .rp-card{background:#fff;border:1px solid var(--line);border-radius:10px;margin-bottom:14px;overflow:hidden}.rp-card-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 13px;border-bottom:1px solid var(--line);background:#F8FAFC}.rp-card-head h3{margin:0;font-size:13px;color:var(--charcoal)}.rp-card-body{padding:12px}.rp-scroll{overflow:auto}
    .rp-table{width:100%;border-collapse:collapse;font-size:12px}.rp-table th,.rp-table td{padding:8px 9px;border-bottom:1px solid #EEF1F4;text-align:left;white-space:nowrap}.rp-table th{position:sticky;top:0;background:#F8FAFC;color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.03em}.rp-table tbody tr:hover{background:#FAFCFD}.rp-table td.rp-cell-wrap{white-space:normal;min-width:180px}.rp-table .num{text-align:right;font-family:var(--mono)}.rp-table .actions{display:flex;gap:5px}.rp-table .icon-btn{border:1px solid var(--line);background:#fff;border-radius:5px;padding:4px 7px;cursor:pointer;font-size:11px}
    .rp-assignments th,.rp-assignments td{padding-block:3px;line-height:1.3}
    .rp-assignment-filter{display:block;max-width:180px;margin-top:3px;padding:3px 4px;border:1px solid var(--line);border-radius:5px;background:#fff;color:var(--ink);font:11px var(--body)}
    .rp-type{display:inline-block;padding:2px 6px;border-radius:10px;background:#EEF2FF;color:#3730A3;font-size:10px;font-weight:700}.rp-status{font-size:10px;font-weight:700;color:var(--amber-deep)}.rp-inactive{opacity:.5}
    .rp-matrix>thead>tr>th:first-child,.rp-matrix>tbody>tr>td:first-child{position:sticky;left:0;background:#fff;z-index:2;min-width:180px}.rp-util{min-width:86px;text-align:center!important;border-left:1px solid #EEF1F4}.rp-util.good{background:#F0FDF4;color:#166534}.rp-util.near{background:#FFFBEB;color:#92400E}.rp-util.over{background:#FEF2F2;color:#B91C1C;font-weight:800}.rp-util small{display:block;font-size:9px;color:inherit;opacity:.78}
    .rp-overload-trigger{display:block;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:help}
    .rp-overload-popup{position:fixed;inset:auto;margin:0;box-sizing:border-box;width:460px;max-width:calc(100% - 16px);max-height:min(360px,var(--rp-popup-space,calc(100vh - 16px)));overflow:auto;overscroll-behavior:contain;padding:12px;border:1px solid #FCA5A5;border-radius:8px;box-shadow:0 6px 20px #0F172A26;background:#fff;color:var(--ink);font:12px/1.45 var(--body);text-align:left;white-space:normal;overflow-wrap:anywhere}
    .rp-overload-popup h4{margin:0;color:#B91C1C;font-size:13px}.rp-overload-day{display:flex;justify-content:space-between;gap:8px;margin-top:8px;padding-top:6px;border-top:1px solid #FEE2E2}.rp-overload-popup ul{margin:3px 0 0;padding-inline-start:18px}.rp-overload-popup li+li{margin-top:3px}
    .rp-overload-action{padding:0;border:0;background:none;color:#1E40AF;font:inherit;text-decoration:underline;cursor:pointer}.rp-overload-action+.rp-overload-action{margin-inline-start:8px}
    .rp-overload-gantt{width:100%;margin-top:8px;border-collapse:collapse;table-layout:fixed;font-size:11px}
    .rp-overload-gantt caption{text-align:left;font-weight:700;margin-bottom:4px}
    .rp-table .rp-overload-gantt th,.rp-table .rp-overload-gantt td{position:static;padding:3px 0;text-align:center;white-space:normal;letter-spacing:normal;text-transform:none;font-size:inherit}
    .rp-table .rp-overload-gantt th:first-child{width:50%;padding-inline:4px;text-align:left}
    .rp-table .rp-overload-gantt .rp-gantt-overday{background:#FEF2F2;color:#B91C1C}
    .rp-overload-gantt .rp-gantt-bar{display:block;height:9px;background:#2563EB}
    .rp-empty{padding:20px;text-align:center;color:var(--muted);font-size:13px}.rp-toolbar{margin-bottom:14px;padding:10px;background:#fff;border:1px solid var(--line);border-radius:9px}.rp-field{display:flex;flex-direction:column;gap:4px}.rp-field label{font-size:10.5px;color:var(--muted);font-weight:700}.rp-field input,.rp-field select,.rp-field textarea{border:1px solid var(--line);border-radius:6px;padding:7px 8px;font:12.5px var(--body);background:#fff;color:var(--ink)}.rp-field textarea{resize:vertical;min-height:64px}
    .rp-import-note{margin:-4px 0 14px;padding:8px 10px;border:1px solid #DBEAFE;border-radius:8px;background:#EFF6FF;color:#1E40AF;font-size:11px}
    .rp-dialog{border:0;border-radius:12px;padding:0;width:min(620px,calc(100vw - 28px));box-shadow:0 20px 60px rgba(15,23,42,.3)}.rp-dialog::backdrop{background:rgba(15,23,42,.5)}.rp-dialog-head{padding:14px 16px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}.rp-dialog-head h3{margin:0;font-size:15px}.rp-dialog-close{border:0;background:none;font-size:20px;cursor:pointer;color:var(--muted)}.rp-form{padding:16px}.rp-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.rp-form-grid .full{grid-column:1/-1}.rp-form-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}.rp-form-error{display:none;margin:0 0 12px;padding:8px 10px;background:#FEF2F2;color:var(--danger);border-radius:6px;font-size:12px}.rp-form-error.show{display:block}.rp-note{font-size:11px;color:var(--muted);margin-top:7px}.rp-card-head .rp-note{margin-top:0}
    @media(max-width:760px){.rp-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.rp-head{flex-direction:column}.rp-form-grid{grid-template-columns:1fr}.rp-form-grid .full{grid-column:auto}}
  `;

  function installCss(){
    if(document.getElementById('resourcePlanningStyles')) return;
    const style = document.createElement('style');
    style.id = 'resourcePlanningStyles';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function todayIso(){
    const now = new Date();
    return [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
  }

  function createRenderer(options){
    installCss();
    const {baseUrl, headers, container, fetchAllRows, escapeHtml, showToast, viewOnly, xlsx, openLinkedActivity} = options;
    const esc = value => escapeHtml(value == null ? '' : String(value));
    let resources = [], assignments = [], tasks = [];
    let rangeStart = mondayOf(todayIso()), rangeEnd = addDays(rangeStart, 27);
    let assignmentResourceId = '';
    let activeDialog = null;

    const url = table => baseUrl + '/rest/v1/' + table;
    async function api(table, method, payload, query){
      const response = await fetch(url(table) + (query || ''), {
        method:method || 'GET',
        headers:{...headers, Prefer:method === 'POST' ? 'return=representation' : 'return=minimal'},
        body:payload === undefined ? undefined : JSON.stringify(payload)
      });
      if(!response.ok){
        const detail = await response.text();
        throw new Error(detail || ('HTTP ' + response.status));
      }
      return method === 'POST' ? response.json() : null;
    }
    function fmt(value){
      return new Intl.NumberFormat('th-TH',{maximumFractionDigits:2}).format(numberValue(value));
    }
    function optionHtml(items, selected, first){
      return (first || '') + items.map(item=>{
        const value = item.value == null ? item : item.value;
        const label = item.label == null ? item : item.label;
        return `<option value="${esc(value)}" ${String(value)===String(selected)?'selected':''}>${esc(label)}</option>`;
      }).join('');
    }
    async function loadData(){
      container.innerHTML = '<div class="dash-empty">กำลังโหลด Resource Planning...</div>';
      try{
        [resources, assignments] = await Promise.all([
          fetchAllRows(url('resource_planning_resources') + '?select=*&order=sort_order.asc,resource_code.asc'),
          fetchAllRows(url('resource_planning_assignments') + '?select=*&order=start_date.asc,created_at.asc')
        ]);
      }catch(error){
        container.innerHTML = `<div class="dash-empty">โหลด Resource Planning ไม่สำเร็จ: ${esc(error.message)}<br><br>กรุณารันไฟล์ <b>supabase/resource_planning.sql</b> ใน Supabase SQL Editor ก่อนใช้งานครั้งแรก</div>`;
        return;
      }
      try{
        tasks = await fetchAllRows(url('project_schedule_activities') + '?select=*&order=sort_order.asc');
      }catch(error){
        tasks = [];
        showToast('โหลด Activities ไม่สำเร็จ: ' + error.message,true);
      }
      render();
    }
    function render(){
      const activeResources = resources.filter(resource => resource.is_active !== false);
      const visibleAssignments = assignments.filter(item => item.status !== 'Cancelled' && item.end_date >= rangeStart && item.start_date <= rangeEnd);
      const summary = summarizeByWeek(activeResources, visibleAssignments, rangeStart, rangeEnd);
      const overloadDayCount = summary.rows.reduce((total,row)=>row.values.reduce((count,value)=>count + value.overloadDays.length,total),0);
      const days = Math.max(1, toDay(rangeEnd) - toDay(rangeStart) + 1);
      const plannedCost = visibleAssignments.reduce((sum,item)=>{
        const resource = resources.find(row=>String(row.id)===String(item.resource_id));
        const overlapStart = item.start_date > rangeStart ? item.start_date : rangeStart;
        const overlapEnd = item.end_date < rangeEnd ? item.end_date : rangeEnd;
        return sum + (overlapEnd >= overlapStart ? datesBetween(overlapStart, overlapEnd).length : 0) * numberValue(item.planned_qty) * numberValue(resource && resource.daily_cost);
      },0);
      container.innerHTML = `
        <div class="rp-head">
          <div><h2>Resource Planning</h2><p>วางแผนกำลังคน เครื่องจักร และผู้รับเหมา พร้อมตรวจ Capacity แบบรายวัน</p></div>
          <div class="rp-actions">${viewOnly?'':`<button class="rp-btn primary" id="rpAddAssignment">+ Assign Resource</button><button class="rp-btn" id="rpAddResource">+ New Resource</button><button class="rp-btn" id="rpImportExcel">Import Excel</button><button class="rp-btn" id="rpExportExcel">Export Excel</button><input id="rpImportFile" type="file" accept=".xlsx,.xls" hidden>`}</div>
        </div>
        ${viewOnly?'':'<div class="rp-import-note">Excel ใช้ 2 ชีต: <b>Resources</b> และ <b>Assignments</b> · เพิ่ม/แก้ไขโดยกรอกข้อมูล · ลบแถวโดยใส่ <b>DELETE</b> ในคอลัมน์ <b>Action</b> · Resources ระบุด้วย <b>Resource Code</b> · Assignments ระบุด้วย <b>Resource Code + Task Code + Seq</b> (Seq = ช่วงที่ 1, 2, … เรียงตาม Start Date — ถ้า Resource เข้างานหลายช่วงใน Activity เดียวกันให้เพิ่มแถวและใส่ Seq ต่อกัน) · ถ้าเปลี่ยน Code จะถือเป็นรายการใหม่ (ให้ DELETE แถวเดิม)</div>'}
        <div class="rp-toolbar">
          <div class="rp-field"><label>Start</label><input id="rpRangeStart" type="date" value="${esc(rangeStart)}"></div>
          <div class="rp-field"><label>End</label><input id="rpRangeEnd" type="date" value="${esc(rangeEnd)}"></div>
          <button class="rp-btn" id="rpApplyRange">Apply</button>
          <button class="rp-btn" id="rpThisMonth">This Month</button>
          <span class="rp-note">${days} วัน · คำนวณทับซ้อนแบบรายวัน</span>
        </div>
        <div class="rp-kpis">
          <div class="rp-kpi"><b>${activeResources.length}</b><span>Active Resources</span></div>
          <div class="rp-kpi"><b>${visibleAssignments.length}</b><span>Assignments in Range</span></div>
          <div class="rp-kpi ${overloadDayCount?'alert':''}"><b>${overloadDayCount}</b><span>Over-capacity Days</span></div>
          <div class="rp-kpi"><b>฿${fmt(plannedCost)}</b><span>Estimated Resource Cost</span></div>
        </div>
        <div class="rp-card">
          <div class="rp-card-head"><h3>Weekly Capacity — Peak per Day</h3><span class="rp-note">แดง = เกิน Capacity (ชี้หรือคลิกเพื่อดูงาน) · เหลือง = ใช้ตั้งแต่ 80%</span></div>
          <div class="rp-scroll">${renderMatrix(summary)}</div>
        </div>
        <div class="rp-card">
          <div class="rp-card-head"><h3>Resource Master (${resources.length})</h3></div>
          <div class="rp-scroll">${renderResources()}</div>
        </div>
        <div class="rp-card">
          <div class="rp-card-head"><h3>Assignments (<span id="rpAssignmentCount" aria-live="polite">${visibleAssignments.length}</span>)</h3>${viewOnly?'':`<div class="rp-actions"><select id="rpSyncDateMode" title="ใช้วันที่จากแผนชุดไหนของ Activity"><option value="plan">Plan</option><option value="forecast">Forecast</option></select><button class="rp-btn" id="rpSyncTaskDates" title="อัปเดต Start / End ของทุก Assignment ที่มี Task Code ให้ตรงกับ Activity ใน Project Schedule">🔗 Update Start/End ตาม Activities</button></div>`}</div>
          <div class="rp-scroll">${renderAssignments(visibleAssignments)}</div>
        </div>
      `;
      bindEvents();
    }
    function renderMatrix(summary){
      if(!summary.rows.length) return '<div class="rp-empty">ยังไม่มี Resource — เพิ่ม Resource ก่อนเริ่มวางแผน</div>';
      const taskCodes = new Map(tasks.filter(task=>task.task_code).map(task=>[task.task_code.trim(),task.task_code]));
      const header = summary.weeks.map(week=>`<th class="rp-util">${esc(week.label)}<small>${esc(week.end.slice(5))}</small></th>`).join('');
      const body = summary.rows.map(({resource,values},rowIndex)=>`
        <tr><td><b>${esc(resource.name)}</b><br><span class="rp-type">${esc(resource.resource_type)}</span> ${esc(resource.unit)} · Cap ${fmt(resource.capacity)}</td>
          ${values.map((value,weekIndex)=>{
            const ratio = value.capacity > 0 ? value.peak / value.capacity : 0;
            const label = `${fmt(value.peak)} / ${fmt(value.capacity)}<small>${Math.round(ratio*100)}%</small>`;
            if(!value.overloaded) return `<td class="rp-util ${ratio >= .8 ? 'near' : 'good'}">${label}</td>`;
            const popupId = `rpOverload-${rowIndex}-${weekIndex}`;
            return `<td class="rp-util over"><button type="button" class="rp-overload-trigger" aria-controls="${popupId}" aria-expanded="false" aria-label="${esc(`ดูงานที่เกิน Capacity: ${resource.name} (${value.week.start} ถึง ${value.week.end}) — ${fmt(value.peak)} / ${fmt(value.capacity)}`)}">${label}</button>${renderOverloadPopup(popupId,resource,value,taskCodes)}</td>`;
          }).join('')}
        </tr>`).join('');
      return `<table class="rp-table rp-matrix"><thead><tr><th>Resource</th>${header}</tr></thead><tbody>${body}</tbody></table>`;
    }
    function renderOverloadGantt(value){
      const {days, rows} = buildOverloadTimeline(value,rangeStart,rangeEnd);
      const dayClass = day => day.overloaded ? ' class="rp-gantt-overday"' : '';
      return `<table class="rp-overload-gantt">
        <caption>Gantt · ช่วงใช้ Resource ตาม Assignment</caption>
        <thead><tr><th scope="col">Activity</th>${days.map(day=>{
          const label = day.date + (day.overloaded ? ' — เกิน Capacity' : '');
          return `<th scope="col"${dayClass(day)} title="${label}" aria-label="${label}"><time datetime="${day.date}">${day.date.slice(8)}</time></th>`;
        }).join('')}</tr></thead>
        <tbody>${rows.map(row=>`<tr><th scope="row">${esc(row.label)}</th>${days.map(day=>row.activeDates.has(day.date)
          ? `<td${dayClass(day)} aria-label="มีแผนใช้ Resource"><span class="rp-gantt-bar"></span></td>`
          : `<td${dayClass(day)}></td>`).join('')}</tr>`).join('')}</tbody>
      </table>
      <div class="rp-note">แท่งสีน้ำเงิน = ช่วงใช้ Resource · วันที่สีแดง = เกิน Capacity</div>`;
    }
    function renderOverloadPopup(id,resource,value,taskCodes){
      const unit = esc(resource.unit);
      return `<div id="${id}" class="rp-overload-popup" popover="auto" tabindex="0" role="region" aria-label="งานตามแผนในวันที่เกิน Capacity">
        <h4>${esc(resource.name)} — งานตามแผนในวันที่เกิน Capacity</h4>
        ${renderOverloadGantt(value)}
        ${viewOnly?'':'<div class="rp-note">กดที่จำนวนเพื่อแก้ไข Assignment</div>'}
        ${value.overloadDays.map(day=>`
          <div class="rp-overload-day"><b><time datetime="${esc(day.date)}">${esc(day.date)}</time></b><span>${fmt(day.quantity)} / ${fmt(value.capacity)} ${unit}</span></div>
          <ul>${day.assignments.map(item=>{
            const activity = item.activity_name || item.task_code || '-';
            const code = item.task_code && item.task_code !== activity ? ` (${esc(item.task_code)})` : '';
            const quantity = `${fmt(item.planned_qty)} ${resource.unit || ''}`.trim();
            const linkedCode = item.task_code && taskCodes.get(item.task_code.trim());
            const editAssignment = viewOnly ? `<b>${esc(quantity)}</b>` : `<button type="button" class="rp-overload-action" data-assignment-id="${esc(item.id)}" aria-label="${esc(`${quantity} — แก้ไข Assignment: ${activity}`)}" title="แก้ไข Assignment"><b>${esc(quantity)}</b></button>`;
            const editActivity = viewOnly || !openLinkedActivity || !linkedCode ? '' : ` <button type="button" class="rp-overload-action" data-task-code="${esc(linkedCode)}" aria-label="${esc(`แก้ไข Activity: ${linkedCode}`)}">แก้ไข Activity</button>`;
            return `<li>${esc(activity)}${code} — ${editAssignment}${editActivity}</li>`;
          }).join('')}</ul>`).join('')}
      </div>`;
    }
    function bindOverloadPopups(){
      const matrix = container.querySelector('.rp-matrix');
      if(!matrix) return;
      matrix.querySelectorAll('.rp-util.over').forEach(cell=>{
        const trigger = cell.querySelector('.rp-overload-trigger');
        const popup = cell.querySelector('.rp-overload-popup');
        const close = ()=>{
          if(popup.matches(':popover-open')) popup.hidePopover();
        };
        const open = ()=>{
          if(popup.matches(':popover-open')) return;
          const anchor = cell.getBoundingClientRect();
          const viewport = document.documentElement;
          const above = anchor.top - 8;
          const below = viewport.clientHeight - anchor.bottom - 8;
          popup.style.removeProperty('--rp-popup-space');
          popup.showPopover({source:trigger});
          const placeBelow = popup.offsetHeight <= below || below >= above;
          popup.style.setProperty('--rp-popup-space', Math.max(0,placeBelow ? below : above)+'px');
          popup.style.left = Math.max(8,Math.min(anchor.left,viewport.clientWidth - popup.offsetWidth - 8))+'px';
          popup.style.top = (placeBelow ? anchor.bottom : anchor.top - popup.offsetHeight)+'px';
        };
        popup.addEventListener('beforetoggle',event=>trigger.setAttribute('aria-expanded',String(event.newState==='open')));
        popup.addEventListener('click',async event=>{
          const button = event.target.closest('.rp-overload-action');
          if(!button) return;
          close();
          trigger.focus({preventScroll:true});
          if(button.dataset.taskCode){
            try{ await openLinkedActivity(button.dataset.taskCode); }
            catch(error){ showToast('เปิด Activity ไม่สำเร็จ: ' + error.message,true); }
          }else{
            editAssignment(button.dataset.assignmentId);
          }
        });
        cell.addEventListener('pointerenter',event=>{ if(event.pointerType==='mouse') open(); });
        cell.addEventListener('pointerleave',()=>{ if(!cell.contains(document.activeElement)) close(); });
        cell.addEventListener('focusout',event=>{
          if(!cell.contains(event.relatedTarget) && !cell.matches(':hover') && !popup.matches(':hover')) close();
        });
        cell.addEventListener('keydown',event=>{
          if(event.key==='Escape' && popup.matches(':popover-open')){
            event.preventDefault();
            if(popup.contains(document.activeElement)) trigger.focus({preventScroll:true});
            close();
          }
        });
        trigger.addEventListener('click',open);
      });
      matrix.parentElement.addEventListener('scroll',()=>matrix.querySelector('.rp-overload-popup:popover-open')?.hidePopover(),{passive:true});
    }
    function renderAssignments(rows){
      const byId = new Map(resources.map(resource=>[String(resource.id),resource]));
      if(!byId.has(assignmentResourceId)) assignmentResourceId = '';
      const resourceOptions = resources.map(resource=>({value:resource.id,label:resource.resource_code+' — '+resource.name}));
      const filter = `<select id="rpAssignmentResourceFilter" class="rp-assignment-filter" aria-label="กรอง Assignments ตาม Resource">${optionHtml(resourceOptions,assignmentResourceId,'<option value="">ทั้งหมด</option>')}</select>`;
      return `<table class="rp-table rp-assignments"><thead><tr><th scope="col">Resource${filter}</th><th>Activity</th><th>Start</th><th>End</th><th class="num">Qty/Day</th><th>Status</th><th>Notes</th>${viewOnly?'':'<th></th>'}</tr></thead><tbody>${rows.map(item=>{
        const resource = byId.get(String(item.resource_id)) || {};
        const activity = item.activity_name || item.task_code || '-';
        return `<tr data-resource-id="${esc(item.resource_id)}"><td><b>${esc(resource.name || 'Missing resource')}</b>${resource.resource_code?`<br><small>${esc(resource.resource_code)}</small>`:''}</td><td class="rp-cell-wrap">${esc(activity)}${item.task_code && item.task_code !== activity?`<br><small>${esc(item.task_code)}</small>`:''}</td><td>${esc(item.start_date)}</td><td>${esc(item.end_date)}</td><td class="num">${fmt(item.planned_qty)} ${esc(resource.unit || '')}</td><td><span class="rp-status">${esc(item.status)}</span></td><td class="rp-cell-wrap">${esc(item.notes)}</td>${viewOnly?'':`<td><div class="actions"><button class="icon-btn rp-edit-assignment" data-id="${esc(item.id)}">แก้ไข</button><button class="icon-btn rp-delete-assignment" data-id="${esc(item.id)}">ลบ</button></div></td>`}</tr>`;
      }).join('')}<tr id="rpAssignmentsEmpty" hidden><td colspan="${viewOnly?7:8}"><div class="rp-empty"></div></td></tr></tbody></table>`;
    }
    function bindAssignmentFilter(){
      const filter = container.querySelector('#rpAssignmentResourceFilter');
      const rows = container.querySelectorAll('.rp-assignments tbody tr[data-resource-id]');
      const count = container.querySelector('#rpAssignmentCount');
      const empty = container.querySelector('#rpAssignmentsEmpty');
      const applyFilter = ()=>{
        assignmentResourceId = filter.value;
        let visibleCount = 0;
        rows.forEach(row=>{
          row.hidden = assignmentResourceId !== '' && row.dataset.resourceId !== assignmentResourceId;
          if(!row.hidden) visibleCount++;
        });
        count.textContent = String(visibleCount);
        empty.hidden = visibleCount > 0;
        if(!visibleCount) empty.querySelector('.rp-empty').textContent = assignmentResourceId
          ? 'ไม่มี Assignment ของ Resource นี้ในช่วงที่เลือก'
          : 'ไม่มี Assignment ในช่วงที่เลือก';
      };
      filter.addEventListener('change',applyFilter);
      applyFilter();
    }
    function renderResources(){
      if(!resources.length) return '<div class="rp-empty">ยังไม่มีข้อมูล Resource Master</div>';
      return `<table class="rp-table"><thead><tr><th>Code</th><th>Name</th><th>Type</th><th class="num">Capacity</th><th>Unit</th><th class="num">Cost/Day</th><th>Active</th><th>Notes</th>${viewOnly?'':'<th></th>'}</tr></thead><tbody>${resources.map(item=>`<tr class="${item.is_active===false?'rp-inactive':''}"><td><b>${esc(item.resource_code)}</b></td><td class="rp-cell-wrap">${esc(item.name)}</td><td><span class="rp-type">${esc(item.resource_type)}</span></td><td class="num">${fmt(item.capacity)}</td><td>${esc(item.unit)}</td><td class="num">${fmt(item.daily_cost)}</td><td>${item.is_active===false?'No':'Yes'}</td><td class="rp-cell-wrap">${esc(item.notes)}</td>${viewOnly?'':`<td><div class="actions"><button class="icon-btn rp-edit-resource" data-id="${esc(item.id)}">แก้ไข</button><button class="icon-btn rp-delete-resource" data-id="${esc(item.id)}">ลบ</button></div></td>`}</tr>`).join('')}</tbody></table>`;
    }
    function bindEvents(){
      bindAssignmentFilter();
      bindOverloadPopups();
      document.getElementById('rpApplyRange').addEventListener('click',()=>{
        const start = document.getElementById('rpRangeStart').value, end = document.getElementById('rpRangeEnd').value;
        if(!start || !end || end < start){ showToast('ช่วงวันที่ไม่ถูกต้อง',true); return; }
        rangeStart = start; rangeEnd = end; render();
      });
      document.getElementById('rpThisMonth').addEventListener('click',()=>{
        const now = new Date(), y = now.getFullYear(), m = now.getMonth();
        rangeStart = toIso(Math.floor(Date.UTC(y,m,1)/DAY_MS)); rangeEnd = toIso(Math.floor(Date.UTC(y,m+1,0)/DAY_MS)); render();
      });
      const addAssignment = document.getElementById('rpAddAssignment');
      if(addAssignment) addAssignment.addEventListener('click',()=>openAssignmentDialog());
      const addResource = document.getElementById('rpAddResource');
      if(addResource) addResource.addEventListener('click',()=>openResourceDialog());
      const importExcel = document.getElementById('rpImportExcel');
      const importFile = document.getElementById('rpImportFile');
      const exportExcel = document.getElementById('rpExportExcel');
      if(importExcel && importFile){
        importExcel.addEventListener('click',()=>importFile.click());
        importFile.addEventListener('change',async event=>{
          const file = event.target.files && event.target.files[0];
          if(file) await importWorkbook(file,importExcel);
          event.target.value = '';
        });
      }
      if(exportExcel) exportExcel.addEventListener('click',exportWorkbook);
      const syncDates = document.getElementById('rpSyncTaskDates');
      if(syncDates) syncDates.addEventListener('click',()=>syncAssignmentDates(syncDates, document.getElementById('rpSyncDateMode').value));
      container.querySelectorAll('.rp-edit-resource').forEach(button=>button.addEventListener('click',()=>openResourceDialog(resources.find(row=>String(row.id)===button.dataset.id))));
      container.querySelectorAll('.rp-delete-resource').forEach(button=>button.addEventListener('click',()=>deleteRecord('resource_planning_resources', button.dataset.id, 'ลบ Resource นี้?')));
      container.querySelectorAll('.rp-edit-assignment').forEach(button=>button.addEventListener('click',()=>editAssignment(button.dataset.id)));
      container.querySelectorAll('.rp-delete-assignment').forEach(button=>button.addEventListener('click',()=>deleteRecord('resource_planning_assignments', button.dataset.id, 'ลบ Assignment นี้?')));
    }
    function editAssignment(id){
      const record = assignments.find(row=>String(row.id)===id);
      if(!record){ showToast('ไม่พบ Assignment ที่ต้องการแก้ไข',true); return; }
      openAssignmentDialog(record);
    }
    function closeDialog(){
      if(activeDialog){ activeDialog.close(); activeDialog.remove(); activeDialog = null; }
    }
    function openDialog(title, formHtml){
      closeDialog();
      activeDialog = document.createElement('dialog');
      activeDialog.className = 'rp-dialog';
      activeDialog.innerHTML = `<div class="rp-dialog-head"><h3>${esc(title)}</h3><button class="rp-dialog-close" type="button" aria-label="Close">×</button></div>${formHtml}`;
      document.body.appendChild(activeDialog);
      activeDialog.querySelector('.rp-dialog-close').addEventListener('click',closeDialog);
      activeDialog.addEventListener('cancel',event=>{event.preventDefault();closeDialog();});
      activeDialog.showModal();
      return activeDialog;
    }
    function openResourceDialog(record){
      const value = record || {resource_code:'',name:'',resource_type:'Labor',capacity:1,unit:'person',daily_cost:0,is_active:true,sort_order:0,notes:''};
      const dialog = openDialog(record?'Edit Resource':'New Resource',`
        <form class="rp-form" id="rpResourceForm"><div class="rp-form-error" id="rpDialogError"></div><div class="rp-form-grid">
          <div class="rp-field"><label>Resource Code *</label><input name="resource_code" required value="${esc(value.resource_code)}"></div>
          <div class="rp-field"><label>Resource Name *</label><input name="name" required value="${esc(value.name)}"></div>
          <div class="rp-field"><label>Type</label><select name="resource_type">${optionHtml(['Labor','Equipment','Subcontractor','Material'],value.resource_type)}</select></div>
          <div class="rp-field"><label>Capacity / Day *</label><input name="capacity" type="number" min="0.0001" step="any" required value="${esc(value.capacity)}"></div>
          <div class="rp-field"><label>Unit</label><input name="unit" value="${esc(value.unit)}" placeholder="person, unit, team"></div>
          <div class="rp-field"><label>Cost / Day</label><input name="daily_cost" type="number" min="0" step="any" value="${esc(value.daily_cost)}"></div>
          <div class="rp-field"><label>Sort Order</label><input name="sort_order" type="number" step="1" value="${esc(value.sort_order)}"></div>
          <div class="rp-field"><label>Active</label><select name="is_active">${optionHtml([{value:'true',label:'Yes'},{value:'false',label:'No'}],String(value.is_active))}</select></div>
          <div class="rp-field full"><label>Notes</label><textarea name="notes">${esc(value.notes)}</textarea></div>
        </div><div class="rp-form-actions"><button class="rp-btn" type="button" data-close>ยกเลิก</button><button class="rp-btn primary" type="submit">บันทึก</button></div></form>`);
      dialog.querySelector('[data-close]').addEventListener('click',closeDialog);
      dialog.querySelector('form').addEventListener('submit',async event=>{
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const payload = {
          resource_code:String(form.get('resource_code')).trim(), name:String(form.get('name')).trim(),
          resource_type:String(form.get('resource_type')), capacity:numberValue(form.get('capacity')),
          unit:String(form.get('unit')).trim() || 'unit', daily_cost:numberValue(form.get('daily_cost')),
          sort_order:parseInt(form.get('sort_order'),10) || 0, is_active:form.get('is_active') === 'true',
          notes:String(form.get('notes')).trim() || null
        };
        await submitForm('resource_planning_resources', record && record.id, payload, 'บันทึก Resource แล้ว', event.currentTarget);
      });
    }
    function openAssignmentDialog(record){
      if(!resources.some(resource=>resource.is_active!==false)){ showToast('เพิ่ม Active Resource ก่อน',true); return; }
      const value = record || {resource_id:resources.find(resource=>resource.is_active!==false).id,task_code:'',activity_name:'',start_date:rangeStart,end_date:rangeEnd,planned_qty:1,status:'Planned',notes:''};
      const resourceOptions = resources.filter(resource=>resource.is_active!==false || String(resource.id)===String(value.resource_id)).map(resource=>({value:resource.id,label:resource.resource_code+' — '+resource.name+' ('+resource.unit+')'}));
      const taskOptions = tasks.map(task=>{const detected = detectTaskDates(task); return {value:detected.code,label:detected.code+' — '+detected.name};});
      const dialog = openDialog(record?'Edit Assignment':'New Assignment',`
        <form class="rp-form" id="rpAssignmentForm"><div class="rp-form-error" id="rpDialogError"></div><div class="rp-form-grid">
          <div class="rp-field full"><label>Resource *</label><select name="resource_id" required>${optionHtml(resourceOptions,value.resource_id)}</select></div>
          <div class="rp-field full"><label>Activity จาก Project Schedule</label><select id="rpTaskSelect">${optionHtml(taskOptions,value.task_code,'<option value="">-- เลือก Activity หรือกรอกเองด้านล่าง --</option>')}</select></div>
          <div class="rp-field"><label>Task Code</label><input name="task_code" value="${esc(value.task_code)}"></div>
          <div class="rp-field"><label>Activity Name *</label><input name="activity_name" required value="${esc(value.activity_name)}"></div>
          <div class="rp-field"><label>Start Date *</label><input name="start_date" type="date" required value="${esc(value.start_date)}"></div>
          <div class="rp-field"><label>End Date *</label><input name="end_date" type="date" required value="${esc(value.end_date)}"></div>
          <div class="rp-field"><label>Quantity / Day *</label><input name="planned_qty" type="number" min="0.0001" step="any" required value="${esc(value.planned_qty)}"></div>
          <div class="rp-field"><label>Status</label><select name="status">${optionHtml(['Planned','Committed','Active','Completed','Cancelled'],value.status)}</select></div>
          <div class="rp-field full"><label>Notes</label><textarea name="notes">${esc(value.notes)}</textarea></div>
        </div><div class="rp-note" id="rpCapacityNote">ระบบจะตรวจโหลดรวมเทียบกับ Capacity ของ Resource เมื่อบันทึก</div>
        <div class="rp-form-actions"><button class="rp-btn" type="button" data-close>ยกเลิก</button><button class="rp-btn primary" type="submit">บันทึก</button></div></form>`);
      const taskSelect = dialog.querySelector('#rpTaskSelect');
      taskSelect.addEventListener('change',()=>{
        const task = tasks.find(item=>String(detectTaskDates(item).code)===taskSelect.value);
        if(!task) return;
        const detected = detectTaskDates(task), form = dialog.querySelector('form');
        form.elements.task_code.value = detected.code;
        form.elements.activity_name.value = detected.name;
        if(detected.start && /^\d{4}-\d{2}-\d{2}$/.test(detected.start)) form.elements.start_date.value = detected.start;
        if(detected.end && /^\d{4}-\d{2}-\d{2}$/.test(detected.end)) form.elements.end_date.value = detected.end;
      });
      dialog.querySelector('[data-close]').addEventListener('click',closeDialog);
      dialog.querySelector('form').addEventListener('submit',async event=>{
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        if(String(form.get('end_date')) < String(form.get('start_date'))){
          showFormError('End Date ต้องไม่น้อยกว่า Start Date'); return;
        }
        const payload = {
          resource_id:String(form.get('resource_id')), task_code:String(form.get('task_code')).trim() || null,
          activity_name:String(form.get('activity_name')).trim(), start_date:String(form.get('start_date')),
          end_date:String(form.get('end_date')), planned_qty:numberValue(form.get('planned_qty')),
          status:String(form.get('status')), notes:String(form.get('notes')).trim() || null
        };
        await submitForm('resource_planning_assignments', record && record.id, payload, 'บันทึก Assignment แล้ว', event.currentTarget);
      });
    }
    function showFormError(message){
      const element = document.getElementById('rpDialogError');
      if(element){ element.textContent = message; element.classList.add('show'); }
    }
    async function submitForm(table, id, payload, success, form){
      const submit = form.querySelector('[type="submit"]');
      submit.disabled = true;
      try{
        await api(table,id?'PATCH':'POST',payload,id?'?id=eq.'+encodeURIComponent(id):'');
        closeDialog(); showToast(success); await loadData();
      }catch(error){ showFormError('บันทึกไม่สำเร็จ: ' + error.message); }
      finally{ if(submit.isConnected) submit.disabled = false; }
    }
    async function deleteRecord(table, id, message){
      if(!window.confirm(message)) return;
      try{ await api(table,'DELETE',undefined,'?id=eq.'+encodeURIComponent(id)); showToast('ลบข้อมูลแล้ว'); await loadData(); }
      catch(error){ showToast('ลบไม่สำเร็จ: ' + error.message,true); }
    }
    async function syncAssignmentDates(button, mode){
      try{
        tasks = await fetchAllRows(url('project_schedule_activities') + '?select=*&order=sort_order.asc');
      }catch(error){ showToast('โหลด Activities ไม่สำเร็จ: ' + error.message,true); return; }
      const result = linkedAssignmentDateUpdates(assignments, tasks, mode);
      const notes = [
        result.unchanged ? `ตรงกันอยู่แล้ว ${result.unchanged} รายการ` : '',
        result.skipped ? `ข้าม Completed/Cancelled ${result.skipped} รายการ` : '',
        result.missing.length ? `ไม่พบ Task Code ${result.missing.length} รายการ: ${result.missing.slice(0,8).join(', ')}${result.missing.length>8?' ...':''}` : '',
        result.invalid.length ? `Activity ไม่มีวันที่ที่ใช้ได้ ${result.invalid.length} รายการ: ${result.invalid.slice(0,8).join(', ')}${result.invalid.length>8?' ...':''}` : ''
      ].filter(Boolean).join('\n');
      if(!result.updates.length){ window.alert('ไม่มี Assignment ที่ต้องอัปเดต' + (notes ? '\n\n' + notes : '')); return; }
      const preview = result.updates.slice(0,10).map(item=>`${item.task_code}: ${item.from.start_date} → ${item.start_date}, ${item.from.end_date} → ${item.end_date}`).join('\n');
      if(!window.confirm(`อัปเดต Start/End ตาม Activities (${mode === 'forecast' ? 'Forecast' : 'Plan'}) ${result.updates.length} รายการ\n\n${preview}${result.updates.length>10?'\n...':''}${notes ? '\n\n' + notes : ''}\n\nดำเนินการตอนนี้?`)) return;
      button.disabled = true;
      let failed = 0;
      for(const item of result.updates){
        try{ await api('resource_planning_assignments','PATCH',{start_date:item.start_date,end_date:item.end_date},'?id=eq.'+encodeURIComponent(item.id)); }
        catch(_error){ failed++; }
      }
      showToast(`อัปเดต ${result.updates.length - failed} รายการ` + (failed ? ` · ล้มเหลว ${failed} รายการ` : ''), failed > 0);
      await loadData();
    }
    function exportWorkbook(){
      if(!xlsx){ showToast('ไม่พบไลบรารี Excel',true); return; }
      const workbook = xlsx.utils.book_new();
      const resourceRows = resources.map(item=>({
        Action:'','Resource Code':item.resource_code,Name:item.name,Type:item.resource_type,
        'Capacity/Day':item.capacity,Unit:item.unit,'Cost/Day':item.daily_cost,Active:item.is_active!==false?'Yes':'No',
        'Sort Order':item.sort_order,Notes:item.notes || ''
      }));
      const byResourceId = new Map(resources.map(item=>[String(item.id),item]));
      const {seqById} = assignmentSeqMap(assignments, resources);
      const assignmentRows = assignments.map(item=>({
        Action:'','Resource Code':(byResourceId.get(String(item.resource_id)) || {}).resource_code || '',
        'Task Code':item.task_code || '',Seq:seqById.get(String(item.id)) || 1,'Activity Name':item.activity_name,'Start Date':item.start_date,'End Date':item.end_date,
        'Quantity/Day':item.planned_qty,Status:item.status,Notes:item.notes || ''
      }));
      const append = (name, rows, headers) => {
        const sheet = xlsx.utils.json_to_sheet(rows, {header:headers});
        xlsx.utils.book_append_sheet(workbook,sheet,name);
      };
      append('Resources',resourceRows,['Action','Resource Code','Name','Type','Capacity/Day','Unit','Cost/Day','Active','Sort Order','Notes']);
      append('Assignments',assignmentRows,['Action','Resource Code','Task Code','Seq','Activity Name','Start Date','End Date','Quantity/Day','Status','Notes']);
      xlsx.writeFile(workbook,'resource_planning_database_' + todayIso() + '.xlsx');
      showToast('Export Excel แล้ว');
    }
    async function importWorkbook(file, button){
      if(!xlsx){ showToast('ไม่พบไลบรารี Excel',true); return; }
      const originalLabel = button.textContent;
      button.disabled = true; button.textContent = 'กำลังนำเข้า...';
      try{
        const workbook = xlsx.read(await file.arrayBuffer(),{type:'array',cellDates:true});
        const resourceSheet = workbook.Sheets.Resources || workbook.Sheets.resources || workbook.Sheets['Resource Master'];
        const assignmentSheet = workbook.Sheets.Assignments || workbook.Sheets.assignments;
        if(!resourceSheet && !assignmentSheet) throw new Error('ไม่พบชีต Resources หรือ Assignments');
        const resourceRows = parseResourceImportRows(resourceSheet ? xlsx.utils.sheet_to_json(resourceSheet,{defval:''}) : []);
        const assignmentRows = parseAssignmentImportRows(assignmentSheet ? xlsx.utils.sheet_to_json(assignmentSheet,{defval:''}) : []);
        if(!resourceRows.length && !assignmentRows.length) throw new Error('ไม่พบข้อมูลในไฟล์ Excel');
        const deleteCount = resourceRows.concat(assignmentRows).filter(row=>row.action==='DELETE').length;
        const saveCount = resourceRows.length + assignmentRows.length - deleteCount;
        if(!window.confirm(`นำเข้า ${file.name}\nเพิ่ม/อัปเดต ${saveCount} รายการ · ลบ ${deleteCount} รายการ\n\nดำเนินการกับฐานข้อมูลตอนนี้?`)) return;
        await applyImport(resourceRows,assignmentRows);
        showToast(`นำเข้า Excel แล้ว (${saveCount} เพิ่ม/แก้ไข, ${deleteCount} ลบ)`);
        await loadData();
      }catch(error){
        showToast('นำเข้าไม่สำเร็จ: ' + error.message,true);
      }finally{
        if(button.isConnected){ button.disabled = false; button.textContent = originalLabel; }
      }
    }
    async function applyImport(resourceRows,importedAssignmentRows){
      const assignmentRows = resolveAssignmentImportIds(importedAssignmentRows, assignments, resources);
      const resourceById = new Map(resources.map(row=>[String(row.id),row]));
      const resourceByCode = new Map(resources.map(row=>[row.resource_code,row]));
      const assignmentById = new Map(assignments.map(row=>[String(row.id),row]));
      const deletingAssignmentIds = new Set(assignmentRows.filter(row=>row.action==='DELETE' && row.id).map(row=>row.id));
      const explicitlyDeletingAssignmentIds = new Set(deletingAssignmentIds);
      const deletingResourceRows = resourceRows.filter(row=>row.action==='DELETE');
      const deletingResourceIds = new Set();
      const importedCodes = new Set();
      resourceRows.forEach(row=>{
        if(row.action !== 'SAVE') return;
        if(importedCodes.has(row.resource_code)) throw new Error('Resource Code ซ้ำในไฟล์: ' + row.resource_code);
        importedCodes.add(row.resource_code);
      });
      deletingResourceRows.forEach(row=>{
        const existing = resourceById.get(String(row.id)) || resourceByCode.get(row.resource_code);
        if(!existing) throw new Error('ไม่พบ Resource ที่ต้องการลบ: ' + (row.resource_code || row.id));
        deletingResourceIds.add(String(existing.id));
      });
      assignments.filter(row=>deletingResourceIds.has(String(row.resource_id))).forEach(row=>deletingAssignmentIds.add(String(row.id)));
      assignmentRows.filter(row=>row.action==='DELETE').forEach(row=>{
        if(!assignmentById.has(String(row.id))) throw new Error('ไม่พบ Assignment ที่ต้องการลบ: ' + row.id);
      });

      const assignmentIds = new Map();
      assignmentRows.forEach(row=>{
        if(!row.id) return;
        const previous = assignmentIds.get(row.id);
        if(previous && previous !== row.action) throw new Error('Assignment ID ถูกระบุทั้งอัปเดตและลบ: ' + row.id);
        if(previous) throw new Error('Assignment ID ซ้ำในไฟล์: ' + row.id);
        assignmentIds.set(row.id,row.action);
      });
      const prospectiveCodes = new Map();
      resources.filter(row=>!deletingResourceIds.has(String(row.id))).forEach(row=>prospectiveCodes.set(row.resource_code,row));
      resourceRows.filter(row=>row.action==='SAVE').forEach(row=>{
        const current = resourceById.get(String(row.id)) || resourceByCode.get(row.resource_code);
        if(current && deletingResourceIds.has(String(current.id))) throw new Error('Resource ถูกระบุทั้งอัปเดตและลบ: ' + row.resource_code);
        if(current) prospectiveCodes.delete(current.resource_code);
        const duplicate = prospectiveCodes.get(row.resource_code);
        if(duplicate && (!current || String(duplicate.id) !== String(current.id))) throw new Error('Resource Code ซ้ำกับข้อมูลเดิม: ' + row.resource_code);
        prospectiveCodes.set(row.resource_code,{...current,...row});
      });
      assignmentRows.filter(row=>row.action==='SAVE').forEach(row=>{
        if(explicitlyDeletingAssignmentIds.has(String(row.id))) throw new Error('Assignment ถูกระบุทั้งอัปเดตและลบ: ' + (row.id || row.activity_name));
        if(!prospectiveCodes.has(row.resource_code)){
          const current = assignmentById.get(String(row.id));
          const removedWithResource = current && deletingResourceIds.has(String(current.resource_id));
          if(!removedWithResource) throw new Error('ไม่พบ Resource Code "' + row.resource_code + '" สำหรับ Assignment');
        }
      });

      for(const id of deletingAssignmentIds){
        if(assignmentById.has(id)) await api('resource_planning_assignments','DELETE',undefined,'?id=eq.'+encodeURIComponent(id));
      }

      for(const id of deletingResourceIds){
        await api('resource_planning_resources','DELETE',undefined,'?id=eq.'+encodeURIComponent(id));
      }

      const effectiveResourceByCode = new Map(resources.filter(row=>!deletingResourceIds.has(String(row.id))).map(row=>[row.resource_code,row]));
      for(const row of resourceRows.filter(row=>row.action==='SAVE')){
        const current = resourceById.get(String(row.id)) || effectiveResourceByCode.get(row.resource_code);
        const {action,id,...payload} = row;
        if(current){
          await api('resource_planning_resources','PATCH',payload,'?id=eq.'+encodeURIComponent(current.id));
          effectiveResourceByCode.delete(current.resource_code);
          const updated = {...current,...payload};
          effectiveResourceByCode.set(updated.resource_code,updated);
        }else{
          const created = await api('resource_planning_resources','POST',id ? {...payload,id} : payload);
          effectiveResourceByCode.set(created[0].resource_code,created[0]);
        }
      }

      for(const row of assignmentRows.filter(row=>row.action==='SAVE')){
        const resource = effectiveResourceByCode.get(row.resource_code);
        const current = assignmentById.get(String(row.id));
        if(!resource && current && deletingResourceIds.has(String(current.resource_id))) continue;
        const {action,id,resource_code,seq,...values} = row;
        const payload = {...values,resource_id:resource.id};
        if(current) await api('resource_planning_assignments','PATCH',payload,'?id=eq.'+encodeURIComponent(current.id));
        else await api('resource_planning_assignments','POST',id ? {...payload,id} : payload);
      }
    }
    loadData();
  }

  const api = {datesBetween,buildDailyLoad,summarizeByWeek,buildOverloadTimeline,detectTaskDates,linkedAssignmentDateUpdates,parseResourceImportRows,parseAssignmentImportRows,resolveAssignmentImportIds,createRenderer};
  root.ResourcePlanning = api;
  if(typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
