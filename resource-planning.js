(function(root){
  'use strict';

  const DAY_MS = 86400000;
  const TS_COL_KEY = 'rp-timesheet-activity-width', TS_COL_MIN = 140, TS_COL_MAX = 720, TS_COL_DEFAULT = 260;
  const MATRIX_MODE_KEY = 'rp-capacity-matrix-mode', MATRIX_DAY_MAX = 120;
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

  // period 'day' gives one column per date (start === end); default 'week' gives Monday-based weeks.
  function summarizeByWeek(resources, assignments, rangeStart, rangeEnd, period){
    const loads = buildDailyLoad(resources, assignments, rangeStart, rangeEnd);
    const weeks = [];
    const label = date => new Intl.DateTimeFormat('en', {day:'2-digit',month:'short',timeZone:'UTC'}).format(new Date(date + 'T00:00:00Z'));
    if(period === 'day'){
      datesBetween(rangeStart, rangeEnd).forEach(date=>weeks.push({start:date, end:date, label:label(date)}));
    }else{
      for(let start = mondayOf(rangeStart); start <= rangeEnd; start = addDays(start, 7)){
        weeks.push({start, end:addDays(start, 6), label:label(start)});
      }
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
          const dailyTotals = dates.map((date,index)=>({date, quantity:dailyLoads[index]?.quantity ?? 0}));
          const loadDays = dailyLoads.filter(day=>day && day.assignments.length);
          return {week, peak, capacity, overloaded:overloadDays.length > 0, overloadDays, loadDays, dailyTotals};
        });
        return {resource, values};
      })
    };
  }

  // isWorkDay(date) — optional working-calendar predicate; without it every day counts as a working day.
  function sumResourceDays(assignments, rangeStart, rangeEnd, isWorkDay){
    const totals = new Map();
    const holidayIn = (start, end) => isWorkDay ? datesBetween(start, end).filter(date=>!isWorkDay(date)).length : 0;
    assignments.forEach(item=>{
      if(item.status === 'Cancelled' || !item.start_date || !item.end_date) return;
      const qty = numberValue(item.planned_qty);
      const entry = totals.get(String(item.resource_id)) || {total:0, inRange:0, holiday:0, inRangeHoliday:0};
      entry.total += datesBetween(item.start_date, item.end_date).length * qty;
      entry.holiday += holidayIn(item.start_date, item.end_date) * qty;
      const start = item.start_date > rangeStart ? item.start_date : rangeStart;
      const end = item.end_date < rangeEnd ? item.end_date : rangeEnd;
      entry.inRange += datesBetween(start, end).length * qty;
      entry.inRangeHoliday += holidayIn(start, end) * qty;
      totals.set(String(item.resource_id), entry);
    });
    return totals;
  }

  function resourceActivePeriods(assignments, isWorkDay){
    const periods = new Map();
    assignments.forEach(item=>{
      if(item.status === 'Cancelled' || !item.start_date || !item.end_date || item.end_date < item.start_date) return;
      const key = String(item.resource_id);
      const entry = periods.get(key) || {start:item.start_date, end:item.end_date, dates:new Set()};
      if(item.start_date < entry.start) entry.start = item.start_date;
      if(item.end_date > entry.end) entry.end = item.end_date;
      if(numberValue(item.planned_qty) > 0) datesBetween(item.start_date, item.end_date).forEach(date=>entry.dates.add(date));
      periods.set(key, entry);
    });
    return new Map([...periods].map(([key,entry])=>{
      const holidayWorkDays = isWorkDay ? [...entry.dates].filter(date=>!isWorkDay(date)).length : 0;
      const calendarWorkDays = isWorkDay ? datesBetween(entry.start, entry.end).filter(isWorkDay).length : toDay(entry.end) - toDay(entry.start) + 1;
      return [key,{start:entry.start, end:entry.end, duration:toDay(entry.end) - toDay(entry.start) + 1, workDays:entry.dates.size, holidayWorkDays, calendarWorkDays}];
    }));
  }

  function calculateManDaysByTask(assignments, resources, activities, mode='plan'){
    const resourceById = new Map(resources.map(resource=>[String(resource.id),resource]));
    const activityByCode = new Map(activities.map(activity=>[String(activity.task_code || '').trim(),activity]));
    const personUnits = new Set(['person','persons','people','man','men','worker','workers','labor','labour','คน']);
    const totals = new Map();
    assignments.forEach(assignment=>{
      if(String(assignment.status || '').toLowerCase()==='cancelled') return;
      const code = String(assignment.task_code || '').trim();
      const activity = activityByCode.get(code);
      const unit = String(resourceById.get(String(assignment.resource_id))?.unit || '').trim().toLowerCase();
      if(!activity || !personUnits.has(unit) || !assignment.start_date || !assignment.end_date) return;
      const planStart = activity.start_date || activity.forecast_start_date || '';
      const planEnd = activity.end_date || activity.forecast_end_date || '';
      const hasForecast = mode==='forecast' && (activity.forecast_start_date || activity.forecast_end_date);
      const selectedStart = hasForecast ? (activity.forecast_start_date || activity.start_date || '') : planStart;
      const selectedEnd = hasForecast ? (activity.forecast_end_date || activity.end_date || '') : planEnd;
      const shift = hasForecast && planStart && selectedStart ? toDay(selectedStart)-toDay(planStart) : 0;
      let start = toDay(assignment.start_date)+shift;
      let end = toDay(assignment.end_date)+shift;
      if(!Number.isFinite(start) || !Number.isFinite(end)) return;
      if(selectedStart) start = Math.max(start,toDay(selectedStart));
      if(selectedEnd) end = Math.min(end,toDay(selectedEnd));
      if(end < start) return;
      const quantity = numberValue(assignment.planned_qty);
      if(quantity <= 0) return;
      totals.set(code,(totals.get(code)||0)+(end-start+1)*quantity);
    });
    return totals;
  }

  function buildOverloadTimeline(value, rangeStart, rangeEnd){
    const start = value.week.start > rangeStart ? value.week.start : rangeStart;
    const end = value.week.end < rangeEnd ? value.week.end : rangeEnd;
    const dates = datesBetween(start,end);
    const overloadDates = new Set(value.overloadDays.map(day=>day.date));
    const totals = new Map((value.dailyTotals || []).map(day=>[day.date, day.quantity]));
    const rows = new Map();
    const seen = new Set();
    const sourceDays = value.overloaded ? value.overloadDays : (value.loadDays || []);
    sourceDays.forEach(day=>day.assignments.forEach(item=>{
      const code = item.task_code?.trim();
      const key = code ? 'task:' + code : 'assignment:' + item.id;
      const name = item.activity_name || code || '-';
      const row = rows.get(key) || {key, taskCode:code || '', assignmentId:code ? '' : String(item.id), label:code && code !== name ? `${name} (${code})` : name, activeDates:new Set(), qtyByDate:new Map()};
      rows.set(key,row);
      const itemKey = item.id != null ? String(item.id) : item;
      if(seen.has(itemKey)) return;
      seen.add(itemKey);
      dates.forEach(date=>{
        if(date >= item.start_date && date <= item.end_date){
          row.activeDates.add(date);
          row.qtyByDate.set(date, (row.qtyByDate.get(date) || 0) + numberValue(item.planned_qty));
        }
      });
    }));
    return {days:dates.map(date=>({date,overloaded:overloadDates.has(date),quantity:totals.get(date) || 0})), rows:[...rows.values()]};
  }

  function buildResourceTimesheet(resource, assignments, rangeStart, rangeEnd, isWorkDay){
    const resourceId = String(resource.id);
    const own = assignments.filter(item=>String(item.resource_id)===resourceId && item.status !== 'Cancelled' && item.start_date && item.end_date);
    if(!rangeStart || !rangeEnd){
      rangeStart = own.reduce((min,item)=>!min || item.start_date < min ? item.start_date : min,'');
      rangeEnd = own.reduce((max,item)=>!max || item.end_date > max ? item.end_date : max,'');
    }
    const dates = datesBetween(rangeStart, rangeEnd);
    const workDate = new Map(dates.map(date=>[date, isWorkDay ? Boolean(isWorkDay(date)) : true]));
    const capacity = numberValue(resource.capacity);
    const rows = new Map();
    const totals = new Map(dates.map(date=>[date,0]));
    own.forEach(item=>{
      const start = item.start_date > rangeStart ? item.start_date : rangeStart;
      const end = item.end_date < rangeEnd ? item.end_date : rangeEnd;
      const active = datesBetween(start, end);
      if(!active.length) return;
      const code = String(item.task_code || '').trim();
      const key = code ? 'task:' + code : 'assignment:' + item.id;
      const name = item.activity_name || code || '-';
      const row = rows.get(key) || {key, taskCode:code, assignmentId:code ? '' : String(item.id), label:code && code !== name ? `${name} (${code})` : name, firstDate:start, qtyByDate:new Map(), total:0, holidayTotal:0};
      rows.set(key,row);
      if(start < row.firstDate) row.firstDate = start;
      const qty = numberValue(item.planned_qty);
      active.forEach(date=>{
        row.qtyByDate.set(date,(row.qtyByDate.get(date) || 0) + qty);
        totals.set(date,totals.get(date) + qty);
        row.total += qty;
        if(!workDate.get(date)) row.holidayTotal += qty;
      });
    });
    const days = dates.map(date=>{
      const quantity = totals.get(date);
      return {date, work:workDate.get(date), quantity, spare:capacity > 0 ? capacity - quantity : null, over:capacity > 0 && quantity > capacity + 1e-9};
    });
    const totalManDays = days.reduce((sum,day)=>sum + day.quantity,0);
    const holidayManDays = days.reduce((sum,day)=>sum + (day.work ? 0 : day.quantity),0);
    return {
      rangeStart, rangeEnd, capacity, days,
      rows:[...rows.values()].sort((a,b)=>a.firstDate.localeCompare(b.firstDate) || a.label.localeCompare(b.label)),
      totalManDays,
      workManDays:totalManDays - holidayManDays,
      holidayManDays,
      holidayDaysWithLoad:days.filter(day=>!day.work && day.quantity > 0).length,
      peak:days.reduce((max,day)=>Math.max(max,day.quantity),0),
      overDays:days.filter(day=>day.over).length
    };
  }

  // Splits a timesheet into print pages of at most maxDays columns; each page keeps only activities with work in its days.
  function splitTimesheetPages(sheet, maxDays){
    const size = Math.max(1, Math.floor(maxDays) || 1);
    const pages = [];
    for(let index = 0; index < sheet.days.length; index += size){
      const days = sheet.days.slice(index, index + size);
      const rows = sheet.rows.map(row=>{
        const total = days.reduce((sum,day)=>sum + (row.qtyByDate.get(day.date) || 0),0);
        return {row, total};
      }).filter(item=>item.total > 0);
      pages.push({start:days[0].date, end:days[days.length - 1].date, days, rows, total:days.reduce((sum,day)=>sum + day.quantity,0)});
    }
    return pages;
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

  // แปลงจำนวนรายวันเป็นช่วง Assignment: วันติดกันที่จำนวนเท่ากันรวมเป็น 1 ช่วง · จำนวน 0 = ไม่เข้างาน (ตัดช่วง)
  function splitDailyQuantities(days){
    const segments = [];
    days.slice().sort((a,b)=>a.date.localeCompare(b.date)).forEach(({date,quantity})=>{
      const qty = numberValue(quantity);
      if(qty <= 0) return;
      const last = segments[segments.length - 1];
      if(last && last.planned_qty === qty && addDays(last.end_date,1) === date) last.end_date = date;
      else segments.push({start_date:date, end_date:date, planned_qty:qty});
    });
    return segments;
  }
  // จับคู่ช่วงใหม่กับ Assignment เดิมตามลำดับ Start Date: ใช้แถวเดิมซ้ำ (PATCH) ก่อน ที่เกินให้เพิ่ม ที่เหลือให้ลบ
  function planAssignmentSplit(existing, segments, template){
    const sorted = existing.slice().sort(compareAssignmentPeriods);
    const plan = {updates:[], inserts:[], deletes:[], unchanged:0};
    segments.forEach((segment,index)=>{
      const current = sorted[index];
      if(!current){ plan.inserts.push({...template, ...segment}); return; }
      if(current.start_date === segment.start_date && current.end_date === segment.end_date && numberValue(current.planned_qty) === segment.planned_qty) plan.unchanged++;
      else plan.updates.push({id:current.id, ...segment});
    });
    plan.deletes = sorted.slice(segments.length).map(row=>row.id);
    return plan;
  }

  const CSS = `
    .rp-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}.rp-head h2{margin:0;color:var(--charcoal);font-size:21px}.rp-head p{margin:4px 0 0;color:var(--muted);font-size:12px}
    .rp-actions,.rp-toolbar{display:flex;gap:8px;align-items:end;flex-wrap:wrap}.rp-btn{border:1px solid var(--line);background:#fff;color:var(--charcoal);border-radius:7px;padding:8px 11px;font:700 12px var(--body);cursor:pointer}.rp-btn.primary{background:var(--amber-deep);border-color:var(--amber-deep);color:#fff}.rp-btn.danger{color:var(--danger);border-color:#FCA5A5;background:#FFF7F7}.rp-btn:disabled{opacity:.45;cursor:not-allowed}
    .rp-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:14px}.rp-kpi{background:#fff;border:1px solid var(--line);border-radius:9px;padding:12px}.rp-kpi b{display:block;font:800 23px var(--mono);color:var(--charcoal)}.rp-kpi span{display:block;margin-top:3px;font-size:11px;color:var(--muted)}.rp-kpi.alert b{color:var(--danger)}
    .rp-card{background:#fff;border:1px solid var(--line);border-radius:10px;margin-bottom:14px;overflow:hidden}.rp-card-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 13px;border-bottom:1px solid var(--line);background:#F8FAFC}.rp-card-head h3{margin:0;font-size:13px;color:var(--charcoal)}.rp-card-body{padding:12px}.rp-scroll{overflow:auto}
    .rp-table{width:100%;border-collapse:collapse;font-size:12px}.rp-table th,.rp-table td{padding:8px 9px;border-bottom:1px solid #EEF1F4;text-align:left;white-space:nowrap}.rp-table th{position:sticky;top:0;background:#F8FAFC;color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.03em}.rp-table tbody tr:hover{background:#FAFCFD}.rp-table td.rp-cell-wrap{white-space:normal;min-width:180px}.rp-table .num{text-align:right;font-family:var(--mono)}.rp-table .actions{display:flex;gap:5px}.rp-table .icon-btn{border:1px solid var(--line);background:#fff;border-radius:5px;padding:4px 7px;cursor:pointer;font-size:11px}
    .rp-assignments th,.rp-assignments td{padding-block:3px;line-height:1.3}
    .rp-sort-btn{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:2px;font:inherit;color:inherit;text-transform:inherit;letter-spacing:inherit}
    .rp-sort-btn:hover,.rp-sort-btn:focus-visible{color:var(--ink);text-decoration:underline}
    .rp-sort-ind{opacity:.55;font-size:9px}
    th[aria-sort="ascending"] .rp-sort-ind,th[aria-sort="descending"] .rp-sort-ind{opacity:1;color:var(--ink)}
    .rp-card-title{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}
    .rp-range-note{font-size:11.5px}
    .rp-link-btn{all:unset;cursor:pointer;color:var(--accent,#2563EB);font-weight:600;text-decoration:underline;margin-left:4px}
    .rp-link-btn:focus-visible{outline:2px solid currentColor;outline-offset:2px}
    .rp-out-range td{background:#FAFAF7;color:var(--muted)}
    .rp-assignment-filter{display:block;max-width:180px;margin-top:3px;padding:3px 4px;border:1px solid var(--line);border-radius:5px;background:#fff;color:var(--ink);font:11px var(--body)}
    .rp-type{display:inline-block;padding:2px 6px;border-radius:10px;background:#EEF2FF;color:#3730A3;font-size:10px;font-weight:700}.rp-status{font-size:10px;font-weight:700;color:var(--amber-deep)}.rp-inactive{opacity:.5}
    .rp-matrix>thead>tr>th:first-child,.rp-matrix>tbody>tr>td:first-child{position:sticky;left:0;background:#fff;z-index:2;min-width:180px}.rp-util{min-width:86px;text-align:center!important;border-left:1px solid #EEF1F4}.rp-util.good{background:#F0FDF4;color:#166534}.rp-util.near{background:#FFFBEB;color:#92400E}.rp-util.over{background:#FEF2F2;color:#B91C1C;font-weight:800}.rp-util small{display:block;font-size:9px;color:inherit;opacity:.78}.rp-mandays{min-width:110px;text-align:right!important;background:#F8FAFC;font-family:var(--mono)}.rp-mandays small{display:block;font-size:9px;color:var(--muted);font-family:var(--body);font-weight:400}
    .rp-note.rp-matrix-note{margin:7px 13px}.rp-matrix .rp-discipline-head{position:static;background:#E8EEF6;color:var(--ink);font-size:12px;text-transform:none;letter-spacing:normal}.rp-discipline-head>span{position:sticky;left:9px}
    .rp-overload-trigger{display:block;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:help}
    .rp-card-head{flex-wrap:wrap}.rp-seg{display:inline-flex;border:1px solid var(--line);border-radius:7px;overflow:hidden;margin-right:auto;background:#fff}.rp-seg-btn{border:0;background:transparent;padding:5px 11px;font:700 11.5px var(--body);color:var(--muted);cursor:pointer}.rp-seg-btn+.rp-seg-btn{border-left:1px solid var(--line)}.rp-seg-btn.active{background:var(--charcoal);color:#fff}.rp-seg-btn:focus-visible{outline:2px solid var(--amber-deep);outline-offset:-2px}
    .rp-matrix .rp-util-day{min-width:44px;padding:6px 3px;font-size:11.5px}.rp-matrix th.rp-util-day{line-height:1.15;text-transform:none;letter-spacing:0;font-size:11.5px}.rp-matrix th.rp-util-day small{font-size:9px;font-weight:400}.rp-util.idle{color:#B6BEC8}.rp-matrix th.rp-off{background:#E2E8F0}.rp-util-day.rp-off.idle,.rp-util-day.rp-off.good{box-shadow:inset 0 0 0 999px rgba(100,116,139,.10)}
    .rp-overload-popup{position:fixed;inset:auto;margin:0;box-sizing:border-box;width:460px;max-width:calc(100% - 16px);max-height:min(360px,var(--rp-popup-space,calc(100vh - 16px)));overflow:auto;overscroll-behavior:contain;padding:12px;border:1px solid #FCA5A5;border-radius:8px;box-shadow:0 6px 20px #0F172A26;background:#fff;color:var(--ink);font:12px/1.45 var(--body);text-align:left;white-space:normal;overflow-wrap:anywhere}
    .rp-overload-popup h4{margin:0;color:#B91C1C;font-size:13px}.rp-overload-day{display:flex;justify-content:space-between;gap:8px;margin-top:8px;padding-top:6px;border-top:1px solid #FEE2E2}.rp-overload-popup ul{margin:3px 0 0;padding-inline-start:18px}.rp-overload-popup.calm{border-color:#CBD5E1}.rp-overload-popup.calm h4{color:var(--charcoal)}.rp-overload-popup.calm .rp-overload-day{border-top-color:#E2E8F0}.rp-overload-popup li+li{margin-top:3px}
    .rp-overload-action{padding:0;border:0;background:none;color:#1E40AF;font:inherit;text-decoration:underline;cursor:pointer}.rp-overload-action+.rp-overload-action{margin-inline-start:8px}
    .rp-gantt-link{margin-inline-start:6px;padding:2px 8px;border:1px solid #BFDBFE;border-radius:999px;background:#EFF6FF;color:#1D4ED8;font:700 11px var(--body);cursor:pointer;white-space:nowrap}.rp-gantt-link:hover{background:#DBEAFE;border-color:#93C5FD}
    .rp-overload-gantt{width:100%;margin-top:8px;border-collapse:collapse;table-layout:fixed;font-size:11px}
    .rp-overload-gantt caption{text-align:left;font-weight:700;margin-bottom:4px}
    .rp-table .rp-overload-gantt th,.rp-table .rp-overload-gantt td{position:static;padding:3px 0;text-align:center;white-space:normal;letter-spacing:normal;text-transform:none;font-size:inherit}
    .rp-table .rp-overload-gantt th:first-child{width:50%;padding-inline:4px;text-align:left}
    .rp-table .rp-overload-gantt .rp-gantt-overday{background:#FEF2F2;color:#B91C1C}
    .rp-overload-gantt .rp-gantt-bar{display:block;min-height:14px;background:#2563EB;color:#fff;font:700 9.5px/14px var(--mono);text-align:center;overflow:hidden}
    .rp-table .rp-overload-gantt tfoot th,.rp-table .rp-overload-gantt tfoot td{border-top:1px solid #CBD5E1;font-weight:700}
    .rp-table .rp-overload-gantt .rp-gantt-total{font-family:var(--mono);color:var(--charcoal)}
    .rp-table .rp-overload-gantt .rp-gantt-total.over{background:#FEE2E2;color:#B91C1C}
    .rp-gantt-edit{padding:0;border:0;background:none;color:#1E40AF;font:inherit;font-weight:700;text-align:left;cursor:pointer}.rp-gantt-edit:hover{text-decoration:underline}
    .rp-table .rp-duration small{display:block;font:9.5px var(--body);color:var(--muted)}.rp-table td.rp-muted{color:var(--muted)}
    .rp-dialog.rp-dialog-wide{width:min(780px,calc(100vw - 28px))}
    .rp-timesheet-open{padding:0;border:0;background:none;color:#1E40AF;font:inherit;text-align:left;cursor:pointer}.rp-timesheet-open:hover b{text-decoration:underline}.rp-timesheet-open:focus-visible{outline:2px solid currentColor;outline-offset:2px}.rp-timesheet-icon{font-size:11px}
    .rp-dialog.rp-dialog-timesheet{width:min(1280px,calc(100vw - 28px))}
    .rp-ts-scroll{overflow:auto;max-height:62vh;border:1px solid #EEF1F4;border-radius:8px}
    .rp-table.rp-timesheet{border-collapse:separate;border-spacing:0}
    .rp-table.rp-timesheet th,.rp-table.rp-timesheet td{padding:4px 5px;text-align:center;font-size:11px;border-left:1px solid #F1F5F9;background:#fff}
    .rp-table.rp-timesheet thead th{position:sticky;top:0;z-index:3;background:#F8FAFC;font:700 11px var(--mono);line-height:1.2}
    .rp-table.rp-timesheet thead th small{display:block;font:400 9px var(--body);color:var(--muted)}
    .rp-table.rp-timesheet th:first-child{position:sticky;left:0;z-index:2;border-left:0;box-shadow:-1px 0 0 #fff;width:var(--rp-ts-col,260px);min-width:var(--rp-ts-col,260px);max-width:var(--rp-ts-col,260px);white-space:normal;overflow-wrap:anywhere;text-align:left;font-family:var(--body)}
    .rp-table.rp-timesheet tfoot th:first-child{white-space:nowrap}
    .rp-ts-flabel{display:block;max-width:calc(var(--rp-ts-col,260px) - 12px);overflow:hidden;text-overflow:ellipsis}
    .rp-ts-resizer{position:absolute;top:0;right:-3px;bottom:0;width:7px;cursor:col-resize;touch-action:none;z-index:1}
    .rp-ts-resizer::after{content:'';position:absolute;top:20%;bottom:20%;left:3px;width:2px;border-radius:1px;background:#CBD5E1}
    .rp-ts-resizer:hover::after,.rp-ts-resizer.active::after,.rp-ts-resizer:focus-visible::after{top:0;bottom:0;background:#2563EB}.rp-ts-resizer:focus-visible{outline:none}
    .rp-table.rp-timesheet tbody th,.rp-table.rp-timesheet tfoot th{top:auto;color:var(--ink);text-transform:none;letter-spacing:normal;font-size:11.5px}
    .rp-table.rp-timesheet tfoot th,.rp-table.rp-timesheet tfoot td{height:28px;box-sizing:border-box;white-space:nowrap}
    .rp-table.rp-timesheet thead th:first-child{z-index:5}
    .rp-table.rp-timesheet .rp-ts-sum{position:sticky;left:var(--rp-ts-sum-left,var(--rp-ts-col,260px));z-index:2;width:72px;min-width:72px;background:#F8FAFC;font-family:var(--mono);font-weight:700;text-align:right;box-shadow:inset -2px 0 0 #E2E8F0}
    .rp-table.rp-timesheet thead .rp-ts-sum{z-index:4}.rp-table.rp-timesheet tfoot .rp-ts-sum{z-index:3;background:#F1F5F9}
    .rp-table.rp-timesheet td.wkend,.rp-table.rp-timesheet th.wkend{background:#F8FAFC}
    .rp-table.rp-timesheet td.holwork{box-shadow:inset 0 -2px 0 #F59E0B}.rp-table.rp-timesheet th.wkend{color:#94A3B8}
    .rp-hol-note{color:#B45309 !important}.rp-ts-sum small.rp-hol-note,.rp-mandays small.rp-hol-note{display:block;font-size:9.5px}
    .rp-table.rp-timesheet thead th.over{background:#FEE2E2;color:#B91C1C}
    .rp-ts-qty{display:inline-block;min-width:22px;padding:1px 3px;border-radius:4px;background:#2563EB;color:#fff;font:700 10.5px var(--mono)}
    .rp-table.rp-timesheet tfoot th,.rp-table.rp-timesheet tfoot td{position:sticky;background:#F1F5F9;font-family:var(--mono);font-weight:700}
    .rp-table.rp-timesheet tfoot .rp-ts-total th,.rp-table.rp-timesheet tfoot .rp-ts-total td{bottom:28px;border-top:2px solid #CBD5E1}
    .rp-table.rp-timesheet tfoot .rp-ts-spare th,.rp-table.rp-timesheet tfoot .rp-ts-spare td{bottom:0}
    .rp-table.rp-timesheet tfoot tr:only-child th,.rp-table.rp-timesheet tfoot tr:only-child td{bottom:0}
    .rp-table.rp-timesheet tfoot th{z-index:3;font-family:var(--body)}
    .rp-table.rp-timesheet tfoot .rp-ts-total td.over{background:#FEE2E2;color:#B91C1C}
    .rp-table.rp-timesheet tfoot td.pos,.rp-ts-pos{color:#166534}.rp-table.rp-timesheet tfoot td.neg,.rp-ts-neg{color:#B91C1C}.rp-table.rp-timesheet tfoot td.neg{background:#FEE2E2}.rp-table.rp-timesheet tfoot td.zero{color:var(--muted)}
    .rp-ts-alert{color:#B91C1C;font-weight:700}
    .rp-daily-fill{display:flex;gap:8px;align-items:end;flex-wrap:wrap;margin-bottom:10px}
    .rp-daily-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;max-height:46vh;overflow-y:auto;overflow-x:hidden;padding:2px}
    .rp-daily-grid>b{font-size:10.5px;color:var(--muted);text-align:center;position:sticky;top:0;background:#fff}
    .rp-day{display:flex;flex-direction:column;gap:2px;min-width:0;box-sizing:border-box;padding:4px;border:1px solid #EEF1F4;border-radius:6px;font-size:10px;color:var(--muted)}
    .rp-day input{width:100%;min-width:0;box-sizing:border-box;padding:4px;border:1px solid var(--line);border-radius:5px;font:12px var(--mono);text-align:right}
    .rp-dialog-wide .rp-form-actions{flex-wrap:wrap}
    .rp-day small{min-height:12px;font:9.5px var(--mono);text-align:right}.rp-day small.over{color:#B91C1C;font-weight:700}
    .rp-day-empty{border:0}
    .rp-daily-preview{margin-top:10px;padding:8px 10px;border:1px solid #DBEAFE;border-radius:8px;background:#EFF6FF;font-size:12px}.rp-daily-preview ol{margin:4px 0 0;padding-inline-start:20px}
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
    let assignmentSort = {key:'',dir:1}, assignmentSortData = [], showAllAssignments = false;
    let activeDialog = null;
    let matrixMode = 'week';
    try{ if(localStorage.getItem(MATRIX_MODE_KEY) === 'day') matrixMode = 'day'; }catch(error){}
    const WorkCal = root.WorkCalendar || null;
    let workCal = null;
    const isWorkDay = date => !workCal || WorkCal.isWorkDay(workCal, date);
    const workPredicate = () => workCal ? isWorkDay : undefined;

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
      if(WorkCal) workCal = (await WorkCal.load({baseUrl, headers})).calendar;
      render();
    }
    function render(){
      const activeResources = resources.filter(resource => resource.is_active !== false);
      const visibleAssignments = assignments.filter(item => item.status !== 'Cancelled' && item.end_date >= rangeStart && item.start_date <= rangeEnd);
      const days = Math.max(1, toDay(rangeEnd) - toDay(rangeStart) + 1);
      const dailyMatrix = matrixMode === 'day' && days <= MATRIX_DAY_MAX;
      const summary = summarizeByWeek(activeResources, visibleAssignments, rangeStart, rangeEnd, dailyMatrix ? 'day' : 'week');
      const overloadDayCount = summary.rows.reduce((total,row)=>row.values.reduce((count,value)=>count + value.overloadDays.length,total),0);
      const plannedCost = visibleAssignments.reduce((sum,item)=>{
        const resource = resources.find(row=>String(row.id)===String(item.resource_id));
        const overlapStart = item.start_date > rangeStart ? item.start_date : rangeStart;
        const overlapEnd = item.end_date < rangeEnd ? item.end_date : rangeEnd;
        return sum + (overlapEnd >= overlapStart ? datesBetween(overlapStart, overlapEnd).length : 0) * numberValue(item.planned_qty) * numberValue(resource && resource.daily_cost);
      },0);
      container.innerHTML = `
        <div class="rp-head">
          <div><h2>Resource Planning</h2><p>วางแผนกำลังคน เครื่องจักร และผู้รับเหมา พร้อมตรวจ Capacity แบบรายวัน</p></div>
          <div class="rp-actions">${WorkCal ? `<button class="rp-btn" id="rpWorkCalendar" title="${esc('ตั้งค่าวันทำงานและวันหยุด — ใช้ร่วมกับ Project Schedule (Gantt) · ' + WorkCal.describe(workCal))}">📅 ปฏิทินการทำงาน</button>` : ''}${viewOnly?'':`<button class="rp-btn primary" id="rpAddAssignment">+ Assign Resource</button><button class="rp-btn" id="rpAddResource">+ New Resource</button><button class="rp-btn" id="rpImportExcel">Import Excel</button><button class="rp-btn" id="rpExportExcel">Export Excel</button><input id="rpImportFile" type="file" accept=".xlsx,.xls" hidden>`}</div>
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
          <div class="rp-card-head"><h3>${dailyMatrix ? 'Daily Capacity — Man Power per Day' : 'Weekly Capacity — Peak per Day'}</h3><div class="rp-seg" role="group" aria-label="มุมมอง Capacity"><button type="button" class="rp-seg-btn${matrixMode==='day'?'':' active'}" data-matrix-mode="week" aria-pressed="${matrixMode!=='day'}">รายสัปดาห์</button><button type="button" class="rp-seg-btn${matrixMode==='day'?' active':''}" data-matrix-mode="day" aria-pressed="${matrixMode==='day'}">รายวัน</button></div><span class="rp-note">คลิกชื่อ Resource เพื่อดู Timesheet รายวัน · ชี้หรือคลิกช่องเพื่อดูงาน · แดง = เกิน Capacity · เหลือง = ใช้ตั้งแต่ 80%${dailyMatrix ? ' · คอลัมน์สีเทา = วันหยุด' : ''}${matrixMode==='day' && !dailyMatrix ? ` · <b class="rp-ts-alert">ช่วงยาวเกิน ${MATRIX_DAY_MAX} วัน จึงแสดงรายสัปดาห์ — เลือกช่วงให้สั้นลงเพื่อดูรายวัน</b>` : ''}</span></div>
          <div class="rp-note rp-matrix-note">จัดกลุ่มตาม Discipline ของ Activity ที่ผูกไว้ทั้งโครงการ · ผู้รับเหมาที่ทำหลายหมวดจะแสดงในทุกหมวดที่เกี่ยวข้อง โดยแต่ละแถวยังแสดงยอดรวมของ Resource เดิม</div>
          <div class="rp-scroll">${renderMatrix(summary, dailyMatrix)}</div>
        </div>
        <div class="rp-card">
          <div class="rp-card-head"><h3>Resource Master (${resources.length})</h3></div>
          <div class="rp-scroll">${renderResources()}</div>
        </div>
        <div class="rp-card">
          <div class="rp-card-head"><div class="rp-card-title"><h3>Assignments (<span id="rpAssignmentCount" aria-live="polite">${visibleAssignments.length}</span>)</h3><span id="rpAssignmentRangeNote" class="rp-note rp-range-note" aria-live="polite" hidden></span></div>${viewOnly?'':`<div class="rp-actions"><select id="rpSyncDateMode" title="ใช้วันที่จากแผนชุดไหนของ Activity"><option value="plan">Plan</option><option value="forecast">Forecast</option></select><button class="rp-btn" id="rpSyncTaskDates" title="อัปเดต Start / End ของทุก Assignment ที่มี Task Code ให้ตรงกับ Activity ใน Project Schedule">🔗 Update Start/End ตาม Activities</button></div>`}</div>
          <div class="rp-scroll">${renderAssignments(assignments.filter(item => item.status !== 'Cancelled'))}</div>
        </div>
      `;
      bindEvents();
    }
    function renderMatrix(summary, daily){
      if(!summary.rows.length) return '<div class="rp-empty">ยังไม่มี Resource — เพิ่ม Resource ก่อนเริ่มวางแผน</div>';
      const taskByCode = new Map(tasks.filter(task=>task.task_code).map(task=>[task.task_code.trim(),task]));
      const disciplinesByResource = new Map();
      assignments.forEach(item=>{
        if(item.status === 'Cancelled') return;
        const discipline = taskByCode.get(item.task_code?.trim())?.wbs_discipline?.trim();
        if(!discipline) return;
        const resourceId = String(item.resource_id);
        if(!disciplinesByResource.has(resourceId)) disciplinesByResource.set(resourceId,new Set());
        disciplinesByResource.get(resourceId).add(discipline);
      });
      const rowsByDiscipline = new Map(), unclassified = [], otherResources = [];
      summary.rows.forEach(row=>{
        const {resource} = row;
        const disciplines = disciplinesByResource.get(String(resource.id));
        if(!['Labor','Subcontractor'].includes(resource.resource_type)) otherResources.push(row);
        else if(!disciplines) unclassified.push(row);
        else disciplines.forEach(discipline=>{
          if(!rowsByDiscipline.has(discipline)) rowsByDiscipline.set(discipline,[]);
          rowsByDiscipline.get(discipline).push(row);
        });
      });
      const groups = [...rowsByDiscipline].sort(([a],[b])=>a.localeCompare(b,'th'));
      if(unclassified.length) groups.push(['ไม่ระบุ Discipline',unclassified]);
      if(otherResources.length) groups.push(['Resource อื่น ๆ',otherResources]);
      const thaiDay = ['อา','จ','อ','พ','พฤ','ศ','ส'];
      const monthFmt = new Intl.DateTimeFormat('th-TH',{month:'short',timeZone:'UTC'});
      const offDay = date => workCal ? !isWorkDay(date) : [0,6].includes(new Date(date + 'T00:00:00Z').getUTCDay());
      const header = summary.weeks.map((week,index)=>{
        if(!daily) return `<th class="rp-util">${esc(week.label)}<small>${esc(week.end.slice(5))}</small></th>`;
        const weekday = new Date(week.start + 'T00:00:00Z').getUTCDay();
        const showMonth = index === 0 || week.start.slice(8) === '01';
        const title = week.start + (workCal && !isWorkDay(week.start) ? ' — ' + WorkCal.dayInfo(workCal, week.start).label : '');
        return `<th class="rp-util rp-util-day${offDay(week.start) ? ' rp-off' : ''}" title="${esc(title)}"><small>${showMonth ? esc(monthFmt.format(new Date(week.start + 'T00:00:00Z'))) : '&nbsp;'}</small>${week.start.slice(8)}<small>${thaiDay[weekday]}</small></th>`;
      }).join('');
      const resourceDays = sumResourceDays(assignments, rangeStart, rangeEnd, workPredicate());
      const renderRow = ({resource,values},rowIndex)=>{
        const days = resourceDays.get(String(resource.id)) || {total:0, inRange:0, holiday:0, inRangeHoliday:0};
        const dayUnit = /^(person|man|คน)/i.test(resource.unit || '') ? 'Man-day' : `${resource.unit || 'Unit'}-day`;
        const holidayNote = days.holiday > 0 ? `<small class="rp-hol-note">วันทำงาน ${fmt(days.total - days.holiday)} · วันหยุด ${fmt(days.holiday)}</small>` : '';
        const holidayTitle = workCal ? ` (วันทำงาน ${fmt(days.total - days.holiday)} · วันหยุด ${fmt(days.holiday)}) · ช่วงที่เลือก ${fmt(days.inRange)} (วันทำงาน ${fmt(days.inRange - days.inRangeHoliday)} · วันหยุด ${fmt(days.inRangeHoliday)})` : ` · ช่วงที่เลือก ${fmt(days.inRange)}`;
        return `
        <tr><td><button type="button" class="rp-timesheet-open" data-resource-id="${esc(resource.id)}" title="เปิด Timesheet กำลังพลรายวัน" aria-label="${esc('เปิด Timesheet กำลังพลรายวัน: ' + resource.name)}"><b>${esc(resource.name)}</b> <span class="rp-timesheet-icon" aria-hidden="true">📅</span></button><br><span class="rp-type">${esc(resource.resource_type)}</span> ${esc(resource.unit)} · Cap ${fmt(resource.capacity)}</td>
          <td class="rp-mandays" title="${esc(`${dayUnit} สะสมทั้งโครงการ ${fmt(days.total)}${holidayTitle}`)}"><b>${fmt(days.total)}</b> <span class="rp-type">${esc(dayUnit)}</span><small>ช่วงที่เลือก ${fmt(days.inRange)}</small>${holidayNote}</td>
          ${values.map((value,weekIndex)=>{
            const ratio = value.capacity > 0 ? value.peak / value.capacity : 0;
            const label = daily ? `${fmt(value.peak)}<small>/${fmt(value.capacity)}</small>` : `${fmt(value.peak)} / ${fmt(value.capacity)}<small>${Math.round(ratio*100)}%</small>`;
            const status = daily && !value.peak ? 'idle' : value.overloaded ? 'over' : ratio >= .8 ? 'near' : 'good';
            const popupId = `rpOverload-${rowIndex}-${weekIndex}`;
            const period = value.week.start === value.week.end ? value.week.start : `${value.week.start} ถึง ${value.week.end}`;
            const ariaLabel = `${value.overloaded ? 'ดูงานที่เกิน Capacity' : 'ดูงานตามแผน'}: ${resource.name} (${period}) — ${fmt(value.peak)} / ${fmt(value.capacity)}`;
            return `<td class="rp-util ${status}${daily ? ' rp-util-day' + (offDay(value.week.start) ? ' rp-off' : '') : ''}" data-resource-id="${esc(resource.id)}"${daily ? ` title="${esc(`${period}: ${fmt(value.peak)} / ${fmt(value.capacity)} (${Math.round(ratio*100)}%)`)}"` : ''}><button type="button" class="rp-overload-trigger" aria-controls="${popupId}" aria-expanded="false" aria-label="${esc(ariaLabel)}">${label}</button>${renderOverloadPopup(popupId,resource,value,taskByCode)}</td>`;
          }).join('')}
        </tr>`;
      };
      let rowIndex = 0;
      const body = groups.map(([discipline,rows])=>`<tbody><tr><th class="rp-discipline-head" scope="rowgroup" colspan="${summary.weeks.length + 2}"><span>${esc(discipline)}</span></th></tr>${rows.map(row=>renderRow(row,rowIndex++)).join('')}</tbody>`).join('');
      return `<table class="rp-table rp-matrix"><thead><tr><th>Resource</th><th class="rp-mandays" title="จำนวน × วัน ของทุก Assignment (ยกเว้น Cancelled) ตลอดทั้งโครงการ">Man-day สะสม<small>ทั้งโครงการ</small></th>${header}</tr></thead>${body}</table>`;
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
        <tbody>${rows.map(row=>`<tr><th scope="row">${viewOnly ? esc(row.label) : `<button type="button" class="rp-gantt-edit" data-task-code="${esc(row.taskCode)}" data-assignment-id="${esc(row.assignmentId)}" title="แก้ไขจำนวนรายวันของ Activity นี้">✎ ${esc(row.label)}</button>`}</th>${days.map(day=>row.activeDates.has(day.date)
          ? `<td${dayClass(day)} aria-label="มีแผนใช้ Resource ${fmt(row.qtyByDate.get(day.date))}"><span class="rp-gantt-bar">${fmt(row.qtyByDate.get(day.date))}</span></td>`
          : `<td${dayClass(day)}></td>`).join('')}</tr>`).join('')}</tbody>
        <tfoot><tr><th scope="row">รวม/วัน (Cap ${fmt(value.capacity)})</th>${days.map(day=>{
          const over = value.capacity > 0 && day.quantity > value.capacity + 1e-9;
          return `<td class="rp-gantt-total${over?' over':''}" title="${day.date}: ${fmt(day.quantity)} / ${fmt(value.capacity)}">${day.quantity ? fmt(day.quantity) : ''}</td>`;
        }).join('')}</tr></tfoot>
      </table>
      <div class="rp-note">แท่งสีน้ำเงิน = ช่วงใช้ Resource (ตัวเลข = จำนวน/วัน) · แถวรวม = ทุก Assignment ของ Resource นี้ในวันนั้น · วันที่สีแดง = เกิน Capacity</div>`;
    }
    function renderOverloadPopup(id,resource,value,taskByCode){
      const unit = esc(resource.unit);
      const title = value.overloaded ? 'งานตามแผนในวันที่เกิน Capacity' : `งานตามแผน ${value.week.start}${value.week.end !== value.week.start ? ' ถึง ' + value.week.end : ''}`;
      const days = value.overloaded ? value.overloadDays : (value.loadDays || []);
      if(!days.length) return `<div id="${id}" class="rp-overload-popup calm" popover="auto" tabindex="0" role="region" aria-label="${esc(title)}">
        <h4>${esc(resource.name)} — ${esc(title)}</h4>
        <div class="rp-note">ไม่มีงานตามแผนใน${value.week.end !== value.week.start ? 'สัปดาห์' : 'วัน'}นี้</div>
      </div>`;
      return `<div id="${id}" class="rp-overload-popup${value.overloaded?'':' calm'}" popover="auto" tabindex="0" role="region" aria-label="${esc(title)}">
        <h4>${esc(resource.name)} — ${esc(title)}</h4>
        ${renderOverloadGantt(value)}
        ${viewOnly?'':'<div class="rp-note">กดชื่อ Activity ใน Gantt เพื่อแก้จำนวนรายวัน · กดที่จำนวนด้านล่างเพื่อแก้ไข Assignment</div>'}
        ${days.map(day=>`
          <div class="rp-overload-day"><b><time datetime="${esc(day.date)}">${esc(day.date)}</time></b><span>${fmt(day.quantity)} / ${fmt(value.capacity)} ${unit}</span></div>
          <ul>${day.assignments.map(item=>{
            const activity = item.activity_name || item.task_code || '-';
            const code = item.task_code && item.task_code !== activity ? ` (${esc(item.task_code)})` : '';
            const quantity = `${fmt(item.planned_qty)} ${resource.unit || ''}`.trim();
            const linkedCode = taskByCode.get(item.task_code?.trim())?.task_code;
            const editAssignment = viewOnly ? `<b>${esc(quantity)}</b>` : `<button type="button" class="rp-overload-action" data-assignment-id="${esc(item.id)}" aria-label="${esc(`${quantity} — แก้ไข Assignment: ${activity}`)}" title="แก้ไข Assignment"><b>${esc(quantity)}</b></button>`;
            const editActivity = viewOnly || !openLinkedActivity || !linkedCode ? '' : ` <button type="button" class="rp-overload-action" data-task-code="${esc(linkedCode)}" aria-label="${esc(`แก้ไข Activity: ${linkedCode}`)}">แก้ไข Activity</button>`;
            return `<li>${esc(activity)}${code} — ${editAssignment}${editActivity}</li>`;
          }).join('')}</ul>`).join('')}
      </div>`;
    }
    function bindOverloadPopups(){
      const matrix = container.querySelector('.rp-matrix');
      if(!matrix) return;
      matrix.querySelectorAll('td.rp-util[data-resource-id]').forEach(cell=>{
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
          const ganttEdit = event.target.closest('.rp-gantt-edit');
          if(ganttEdit){
            close();
            trigger.focus({preventScroll:true});
            openDailyQuantityDialog(cell.dataset.resourceId, ganttEdit.dataset.taskCode, ganttEdit.dataset.assignmentId);
            return;
          }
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
      assignmentSortData = [];
      const sortTh = (key,label,cls='')=>`<th scope="col"${cls?` class="${cls}"`:''} aria-sort="none"><button type="button" class="rp-sort-btn" data-sort-key="${key}">${label}<span class="rp-sort-ind" aria-hidden="true"></span></button>${key==='resource'?filter:''}</th>`;
      return `<table class="rp-table rp-assignments"><thead><tr>${sortTh('resource','Resource')}${sortTh('activity','Activity')}${sortTh('start','Start')}${sortTh('end','End')}${sortTh('qty','Qty/Day','num')}${sortTh('status','Status')}${sortTh('notes','Notes')}${viewOnly?'':'<th></th>'}</tr></thead><tbody>${rows.map(item=>{
        const resource = byId.get(String(item.resource_id)) || {};
        const activity = item.activity_name || item.task_code || '-';
        const sortData = {resource:resource.resource_code || resource.name || '',activity:item.task_code || activity,start:item.start_date || '',end:item.end_date || '',qty:Number(item.planned_qty) || 0,status:item.status || '',notes:item.notes || ''};
        const sortIndex = assignmentSortData.push(sortData) - 1;
        const outRange = item.end_date < rangeStart || item.start_date > rangeEnd;
        return `<tr data-resource-id="${esc(item.resource_id)}" data-sort-index="${sortIndex}"${outRange?' data-out-range="1" class="rp-out-range"':''}><td><b>${esc(resource.name || 'Missing resource')}</b>${resource.resource_code?`<br><small>${esc(resource.resource_code)}</small>`:''}</td><td class="rp-cell-wrap">${esc(activity)}${item.task_code && item.task_code !== activity?`<br><small>${esc(item.task_code)}</small>`:''}</td><td>${esc(item.start_date)}</td><td>${esc(item.end_date)}</td><td class="num">${fmt(item.planned_qty)} ${esc(resource.unit || '')}</td><td><span class="rp-status">${esc(item.status)}</span></td><td class="rp-cell-wrap">${esc(item.notes)}</td>${viewOnly?'':`<td><div class="actions"><button class="icon-btn rp-edit-assignment" data-id="${esc(item.id)}">แก้ไข</button><button class="icon-btn rp-delete-assignment" data-id="${esc(item.id)}">ลบ</button></div></td>`}</tr>`;
      }).join('')}<tr id="rpAssignmentsEmpty" hidden><td colspan="${viewOnly?7:8}"><div class="rp-empty"></div></td></tr></tbody></table>`;
    }
    function bindAssignmentFilter(){
      const filter = container.querySelector('#rpAssignmentResourceFilter');
      const rows = container.querySelectorAll('.rp-assignments tbody tr[data-resource-id]');
      const count = container.querySelector('#rpAssignmentCount');
      const empty = container.querySelector('#rpAssignmentsEmpty');
      const rangeNote = container.querySelector('#rpAssignmentRangeNote');
      const applyFilter = ()=>{
        assignmentResourceId = filter.value;
        let visibleCount = 0, outOfRangeCount = 0;
        rows.forEach(row=>{
          const resourceMatch = assignmentResourceId === '' || row.dataset.resourceId === assignmentResourceId;
          const outOfRange = row.dataset.outRange === '1';
          if(resourceMatch && outOfRange) outOfRangeCount++;
          row.hidden = !resourceMatch || (outOfRange && !showAllAssignments);
          if(!row.hidden) visibleCount++;
        });
        count.textContent = String(visibleCount);
        rangeNote.hidden = !outOfRangeCount;
        rangeNote.innerHTML = showAllAssignments
          ? `รวม ${outOfRangeCount} รายการนอกช่วงวันที่ <button type="button" class="rp-link-btn" id="rpToggleAllAssignments">แสดงเฉพาะช่วงวันที่</button>`
          : `ซ่อน ${outOfRangeCount} รายการนอกช่วงวันที่ <button type="button" class="rp-link-btn" id="rpToggleAllAssignments">แสดงทั้งหมด</button>`;
        empty.hidden = visibleCount > 0;
        if(!visibleCount) empty.querySelector('.rp-empty').textContent = assignmentResourceId
          ? 'ไม่มี Assignment ของ Resource นี้ในช่วงที่เลือก'
          : 'ไม่มี Assignment ในช่วงที่เลือก';
      };
      filter.addEventListener('change',applyFilter);
      rangeNote.addEventListener('click',event=>{
        if(!event.target.closest('#rpToggleAllAssignments')) return;
        showAllAssignments = !showAllAssignments;
        applyFilter();
        rangeNote.querySelector('#rpToggleAllAssignments')?.focus();
      });
      applyFilter();
      bindAssignmentSort();
    }
    function bindAssignmentSort(){
      const table = container.querySelector('.rp-assignments');
      if(!table) return;
      const tbody = table.tBodies[0];
      const empty = tbody.querySelector('#rpAssignmentsEmpty');
      const collator = new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
      const applySort = ()=>{
        table.querySelectorAll('.rp-sort-btn').forEach(btn=>{
          const active = btn.dataset.sortKey === assignmentSort.key;
          btn.closest('th').setAttribute('aria-sort',active?(assignmentSort.dir>0?'ascending':'descending'):'none');
          btn.querySelector('.rp-sort-ind').textContent = active?(assignmentSort.dir>0?' ▲':' ▼'):' ↕';
        });
        if(!assignmentSort.key) return;
        const {key,dir} = assignmentSort;
        const rows = [...tbody.querySelectorAll('tr[data-resource-id]')].map((row,index)=>({row,index,data:assignmentSortData[row.dataset.sortIndex] || {}}));
        rows.sort((a,b)=>{
          const x = a.data[key], y = b.data[key];
          const blankX = x === '' || x == null, blankY = y === '' || y == null;
          if(blankX !== blankY) return blankX ? 1 : -1;
          const diff = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x),String(y));
          return diff * dir || collator.compare(String(a.data.start),String(b.data.start)) || a.index - b.index;
        });
        rows.forEach(({row})=>tbody.insertBefore(row,empty));
      };
      table.querySelectorAll('.rp-sort-btn').forEach(btn=>btn.addEventListener('click',()=>{
        const key = btn.dataset.sortKey;
        assignmentSort = assignmentSort.key === key ? {key,dir:-assignmentSort.dir} : {key,dir:1};
        applySort();
      }));
      applySort();
    }
    function renderResources(){
      if(!resources.length) return '<div class="rp-empty">ยังไม่มีข้อมูล Resource Master</div>';
      const periods = resourceActivePeriods(assignments, workPredicate());
      const periodCells = item => {
        const p = periods.get(String(item.id));
        if(!p) return '<td class="num rp-muted">—</td><td class="num rp-muted">—</td><td class="num rp-muted">—</td>';
        const gap = p.duration - p.workDays;
        const parts = [];
        if(gap > 0) parts.push(`ทำงาน ${fmt(p.workDays)} วัน · ว่าง ${fmt(gap)}`);
        if(workCal && p.calendarWorkDays !== p.duration) parts.push(`วันทำงานตามปฏิทิน ${fmt(p.calendarWorkDays)}`);
        if(p.holidayWorkDays > 0) parts.push(`<span class="rp-hol-note">ทำงานวันหยุด ${fmt(p.holidayWorkDays)} วัน</span>`);
        const note = parts.length ? `<small>${parts.join(' · ')}</small>` : '';
        return `<td class="num">${esc(p.start)}</td><td class="num">${esc(p.end)}</td><td class="num rp-duration" title="${esc(`${p.start} → ${p.end} · ${p.duration} วันปฏิทิน · มีงาน ${p.workDays} วัน${workCal ? ` · วันทำงานตามปฏิทิน ${p.calendarWorkDays} วัน · มีงานในวันหยุด ${p.holidayWorkDays} วัน` : ''}`)}">${fmt(p.duration)} วัน${note}</td>`;
      };
      return `<table class="rp-table"><thead><tr><th>Code</th><th>Name</th><th>Type</th><th class="num">Capacity</th><th>Unit</th><th class="num">Cost/Day</th><th class="num" title="วันเริ่ม Assignment แรก (ไม่รวม Cancelled)">Start Date</th><th class="num" title="วันจบ Assignment สุดท้าย (ไม่รวม Cancelled)">End Date</th><th class="num" title="จำนวนวันปฏิทินตั้งแต่ Start ถึง End">Duration</th><th>Active</th><th>Notes</th>${viewOnly?'':'<th></th>'}</tr></thead><tbody>${resources.map(item=>`<tr class="${item.is_active===false?'rp-inactive':''}"><td><b>${esc(item.resource_code)}</b></td><td class="rp-cell-wrap">${esc(item.name)}</td><td><span class="rp-type">${esc(item.resource_type)}</span></td><td class="num">${fmt(item.capacity)}</td><td>${esc(item.unit)}</td><td class="num">${fmt(item.daily_cost)}</td>${periodCells(item)}<td>${item.is_active===false?'No':'Yes'}</td><td class="rp-cell-wrap">${esc(item.notes)}</td>${viewOnly?'':`<td><div class="actions"><button class="icon-btn rp-edit-resource" data-id="${esc(item.id)}">แก้ไข</button><button class="icon-btn rp-delete-resource" data-id="${esc(item.id)}">ลบ</button></div></td>`}</tr>`).join('')}</tbody></table>`;
    }
    function bindEvents(){
      bindAssignmentFilter();
      bindOverloadPopups();
      container.querySelectorAll('[data-matrix-mode]').forEach(button=>button.addEventListener('click',()=>{
        if(matrixMode === button.dataset.matrixMode) return;
        matrixMode = button.dataset.matrixMode;
        try{ localStorage.setItem(MATRIX_MODE_KEY, matrixMode); }catch(error){}
        render();
      }));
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
      container.querySelectorAll('.rp-timesheet-open').forEach(button=>button.addEventListener('click',()=>openTimesheetDialog(button.dataset.resourceId,'range')));
      const calendarButton = document.getElementById('rpWorkCalendar');
      if(calendarButton) calendarButton.addEventListener('click',()=>WorkCal.openDialog({baseUrl, headers, showToast, viewOnly, onSaved:calendar=>{ workCal = calendar; render(); }}));
    }
    function openTimesheetDialog(resourceId, scope){
      const resource = resources.find(row=>String(row.id)===String(resourceId));
      if(!resource){ showToast('ไม่พบ Resource',true); return; }
      const sheet = scope === 'all' ? buildResourceTimesheet(resource, assignments, '', '', workPredicate()) : buildResourceTimesheet(resource, assignments, rangeStart, rangeEnd, workPredicate());
      const unit = resource.unit || '';
      const thaiDay = ['อา','จ','อ','พ','พฤ','ศ','ส'];
      const monthFmt = new Intl.DateTimeFormat('th-TH',{month:'short',timeZone:'UTC'});
      const scopeSelect = `<div class="rp-field"><label for="rpTsScope">ช่วงเวลา</label><select id="rpTsScope"><option value="range"${scope==='all'?'':' selected'}>ช่วงที่เลือก (${esc(rangeStart)} → ${esc(rangeEnd)})</option><option value="all"${scope==='all'?' selected':''}>ทั้งโครงการ</option></select></div>`;
      const canPrint = sheet.days.length > 0 && sheet.rows.length > 0 && sheet.days.length <= 400;
      const printButton = canPrint ? '<button type="button" class="rp-btn" id="rpTsPrint" title="พิมพ์หรือบันทึกเป็น PDF ขนาด A4 แนวนอน (เลือก Save as PDF ในหน้าต่างพิมพ์)">🖨 Print PDF (A4)</button>' : '';
      let body;
      if(!sheet.days.length || !sheet.rows.length){
        body = '<div class="rp-empty">ไม่มี Activity ที่ใช้ Resource นี้ในช่วงเวลาที่เลือก</div>';
      }else if(sheet.days.length > 400){
        body = `<div class="rp-empty">ช่วงเวลายาว ${sheet.days.length} วัน (เกิน 400 วัน) — กรุณาเลือกช่วงที่สั้นลงบน Dashboard</div>`;
      }else{
        const dayClass = day => {
          const weekday = new Date(day.date + 'T00:00:00Z').getUTCDay();
          const off = workCal ? !day.work : weekday === 0 || weekday === 6;
          return [off ? 'wkend' : '', workCal && !day.work && day.quantity > 0 ? 'holwork' : '', day.over ? 'over' : ''].filter(Boolean).join(' ');
        };
        const dayTitle = day => day.date + (workCal && !day.work ? ' — ' + WorkCal.dayInfo(workCal, day.date).label : '');
        const cls = day => { const c = dayClass(day); return c ? ` class="${c}"` : ''; };
        const head = sheet.days.map((day,index)=>{
          const date = new Date(day.date + 'T00:00:00Z');
          const showMonth = index === 0 || day.date.slice(8) === '01';
          return `<th scope="col"${cls(day)} title="${esc(dayTitle(day))}"><time datetime="${day.date}">${showMonth ? `<small>${esc(monthFmt.format(date))}</small>` : '<small>&nbsp;</small>'}${day.date.slice(8)}<small>${thaiDay[date.getUTCDay()]}</small></time></th>`;
        }).join('');
        const splitSmall = (total, holiday) => workCal && holiday > 0 ? `<small class="rp-hol-note" title="วันทำงาน ${fmt(total - holiday)} · วันหยุด ${fmt(holiday)}">หยุด ${fmt(holiday)}</small>` : '';
        const rows = sheet.rows.map(row=>{
          const label = viewOnly ? esc(row.label) : `<button type="button" class="rp-gantt-edit" data-task-code="${esc(row.taskCode)}" data-assignment-id="${esc(row.assignmentId)}" title="ปรับจำนวนคนรายวันของ Activity นี้">✎ ${esc(row.label)}</button>`;
          return `<tr><th scope="row">${label}</th><td class="rp-ts-sum">${fmt(row.total)}${splitSmall(row.total, row.holidayTotal)}</td>${sheet.days.map(day=>{
            const qty = row.qtyByDate.get(day.date);
            return `<td${cls(day)}>${qty ? `<span class="rp-ts-qty">${fmt(qty)}</span>` : ''}</td>`;
          }).join('')}</tr>`;
        }).join('');
        const totalRow = sheet.days.map(day=>`<td${cls(day)} title="${esc(`${dayTitle(day)}: ${fmt(day.quantity)} / ${fmt(sheet.capacity)} ${unit}`)}">${day.quantity ? fmt(day.quantity) : '0'}</td>`).join('');
        const spareRow = sheet.capacity > 0 ? `<tr class="rp-ts-spare"><th scope="row" title="เหลือ (+) / เกิน (−) เทียบ Cap ${fmt(sheet.capacity)}"><span class="rp-ts-flabel">เหลือ (+) / เกิน (−) เทียบ Cap ${fmt(sheet.capacity)}</span></th><td class="rp-ts-sum"></td>${sheet.days.map(day=>{
          const spare = day.spare;
          const state = spare < -1e-9 ? 'neg' : spare > 1e-9 ? 'pos' : 'zero';
          return `<td class="${state}${dayClass(day) ? ' ' + dayClass(day) : ''}">${spare > 1e-9 ? '+' : ''}${fmt(spare)}</td>`;
        }).join('')}</tr>` : '';
        body = `<div class="rp-ts-scroll"><table class="rp-table rp-timesheet" style="--rp-ts-col:${timesheetColWidth()}px">
          <thead><tr><th scope="col">Activity (${sheet.rows.length})<span class="rp-ts-resizer" role="separator" aria-orientation="vertical" aria-label="ปรับความกว้างคอลัมน์ Activity" aria-valuemin="${TS_COL_MIN}" aria-valuemax="${TS_COL_MAX}" aria-valuenow="${timesheetColWidth()}" tabindex="0" title="ลากเพื่อปรับความกว้าง · ดับเบิลคลิกเพื่อคืนค่าเดิม"></span></th><th scope="col" class="rp-ts-sum">รวม<small>${esc(unit)}-day</small></th>${head}</tr></thead>
          <tbody>${rows}</tbody>
          <tfoot><tr class="rp-ts-total"><th scope="row"><span class="rp-ts-flabel">Man Power รวม/วัน</span></th><td class="rp-ts-sum">${fmt(sheet.totalManDays)}${splitSmall(sheet.totalManDays, sheet.holidayManDays)}</td>${totalRow}</tr>${spareRow}</tfoot>
        </table></div>`;
      }
      const holidayStats = workCal ? ` · <span title="Man-day ที่ตกในวันทำงานตามปฏิทิน">วันทำงาน ${fmt(sheet.workManDays)}</span> · <span class="${sheet.holidayManDays ? 'rp-hol-note' : ''}" title="Man-day ที่ตกในวันหยุด (ประจำสัปดาห์ + วันหยุดพิเศษ) — ${sheet.holidayDaysWithLoad} วัน">วันหยุด ${fmt(sheet.holidayManDays)} (${sheet.holidayDaysWithLoad} วัน)</span>` : '';
      const stats = sheet.days.length ? `${esc(sheet.rangeStart)} → ${esc(sheet.rangeEnd)} · ${sheet.days.length} วัน · ${sheet.rows.length} Activities · Peak ${fmt(sheet.peak)} / Cap ${fmt(sheet.capacity)} ${esc(unit)} · รวม ${fmt(sheet.totalManDays)} ${esc(unit)}-day${holidayStats} · <span class="${sheet.overDays ? 'rp-ts-alert' : ''}">เกิน Capacity ${sheet.overDays} วัน</span>` : '';
      const dialog = openDialog('Timesheet กำลังพล — ' + resource.name, `
        <div class="rp-form">
          <div class="rp-daily-fill">${scopeSelect}${printButton}<div class="rp-note" style="margin:0 0 6px">${stats}</div></div>
          ${body}
          <div class="rp-note">ตัวเลข = จำนวน ${esc(unit)} ตามแผนของแต่ละ Activity ต่อวัน (ไม่รวม Cancelled)${workCal ? ' · คอลัมน์สีเทา = วันหยุดตามปฏิทินการทำงาน (ขอบส้ม = มีคนทำงานวันหยุด)' : ''} · แถวล่าง: <b class="rp-ts-pos">+ เหลือ</b> เพิ่มคนให้งานอื่นได้ · <b class="rp-ts-neg">− เกิน</b> ต้องลดหรือเลื่อนงาน${viewOnly ? '' : ' · คลิกชื่อ Activity เพื่อปรับจำนวนรายวัน'}</div>
        </div>`);
      dialog.classList.add('rp-dialog-timesheet');
      dialog.querySelector('#rpTsScope').addEventListener('change',event=>openTimesheetDialog(resource.id,event.target.value));
      dialog.querySelector('#rpTsPrint')?.addEventListener('click',()=>printTimesheet(resource, sheet));
      bindTimesheetResizer(dialog);
      dialog.querySelectorAll('.rp-timesheet .rp-gantt-edit').forEach(button=>button.addEventListener('click',()=>{
        openDailyQuantityDialog(resource.id, button.dataset.taskCode, button.dataset.assignmentId, ()=>openTimesheetDialog(resource.id, scope));
      }));
    }
    function printTimesheet(resource, sheet){
      const unit = resource.unit || '';
      const thaiDay = ['อา','จ','อ','พ','พฤ','ศ','ส'];
      const monthFmt = new Intl.DateTimeFormat('th-TH',{month:'short',timeZone:'UTC'});
      const dateFmt = new Intl.DateTimeFormat('th-TH',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
      const thDate = iso => dateFmt.format(new Date(iso + 'T00:00:00Z'));
      const offDay = day => workCal ? !day.work : [0,6].includes(new Date(day.date + 'T00:00:00Z').getUTCDay());
      const dayCls = day => [offDay(day) ? 'off' : '', day.over ? 'over' : ''].filter(Boolean).join(' ');
      const cls = day => { const c = dayCls(day); return c ? ` class="${c}"` : ''; };
      const pages = splitTimesheetPages(sheet, 31);
      const printed = new Intl.DateTimeFormat('th-TH',{dateStyle:'medium',timeStyle:'short'}).format(new Date());
      const summary = `ช่วง ${esc(thDate(sheet.rangeStart))} – ${esc(thDate(sheet.rangeEnd))} (${sheet.days.length} วัน) · ${sheet.rows.length} Activities · Capacity ${fmt(sheet.capacity)} ${esc(unit)}/วัน · Peak ${fmt(sheet.peak)} · รวม ${fmt(sheet.totalManDays)} ${esc(unit)}-day${workCal ? ` (วันทำงาน ${fmt(sheet.workManDays)} · วันหยุด ${fmt(sheet.holidayManDays)})` : ''} · เกิน Capacity ${sheet.overDays} วัน`;
      const pageHtml = (page, pageIndex) => {
        const head = page.days.map((day,index)=>{
          const date = new Date(day.date + 'T00:00:00Z');
          const month = index === 0 || day.date.slice(8) === '01' ? esc(monthFmt.format(date)) : '&nbsp;';
          return `<th${cls(day)}><small>${month}</small>${day.date.slice(8)}<small>${thaiDay[date.getUTCDay()]}</small></th>`;
        }).join('');
        const filler = '<col>'.repeat(Math.max(0, 31 - page.days.length));
        const rows = page.rows.map(({row,total})=>`<tr><th class="act">${esc(row.label)}</th><td class="sum">${fmt(total)}</td>${page.days.map(day=>{
          const qty = row.qtyByDate.get(day.date);
          return `<td${cls(day)}>${qty ? fmt(qty) : ''}</td>`;
        }).join('')}</tr>`).join('');
        const totals = page.days.map(day=>`<td${cls(day)}>${fmt(day.quantity)}</td>`).join('');
        const spare = sheet.capacity > 0 ? `<tr class="spare"><th class="act">เหลือ (+) / เกิน (−) เทียบ Cap ${fmt(sheet.capacity)}</th><td class="sum"></td>${page.days.map(day=>{
          const value = day.spare;
          const state = value < -1e-9 ? 'neg' : value > 1e-9 ? 'pos' : '';
          return `<td class="${[state, dayCls(day)].filter(Boolean).join(' ')}">${value > 1e-9 ? '+' : ''}${fmt(value)}</td>`;
        }).join('')}</tr>` : '';
        return `<section class="page">
          <header><div><h1>Timesheet กำลังพล — ${esc(resource.name)}</h1><p>${esc(resource.resource_code || '')}${resource.resource_type ? ' · ' + esc(resource.resource_type) : ''} · ${summary}</p></div><div class="meta">หน้า ${pageIndex + 1} / ${pages.length}<br>${esc(thDate(page.start))} – ${esc(thDate(page.end))}</div></header>
          <table><colgroup><col class="c-act"><col class="c-sum">${page.days.map(()=>'<col>').join('')}${filler}</colgroup>
            <thead><tr><th class="act">Activity (${page.rows.length})</th><th class="sum">รวม<small>${esc(unit)}-day</small></th>${head}</tr></thead>
            <tbody>${rows || `<tr><td colspan="${page.days.length + 2}" class="empty">ไม่มีงานในช่วงนี้</td></tr>`}</tbody>
            <tfoot><tr class="total"><th class="act">Man Power รวม/วัน</th><td class="sum">${fmt(page.total)}</td>${totals}</tr>${spare}</tfoot>
          </table>
          ${pageIndex === pages.length - 1 ? `<div class="legend">ตัวเลข = จำนวน ${esc(unit)} ตามแผนของแต่ละ Activity ต่อวัน (ไม่รวม Cancelled) · คอลัมน์สีเทา = ${workCal ? 'วันหยุดตามปฏิทินการทำงาน' : 'เสาร์–อาทิตย์'} · สีแดง = เกิน Capacity</div>
          <div class="sign">${['ผู้จัดทำ','ผู้ตรวจสอบ','ผู้อนุมัติ'].map(role=>`<div><span></span>${role}<br><small>วันที่ ........../........../..........</small></div>`).join('')}</div>` : ''}
          <footer>พิมพ์เมื่อ ${esc(printed)}</footer>
        </section>`;
      };
      const title = `Timesheet_${resource.resource_code || resource.name}_${sheet.rangeStart}_${sheet.rangeEnd}`.replace(/[\\/:*?"<>|\s]+/g,'_');
      const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
        @page{size:A4 landscape;margin:8mm}
        *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        body{margin:0;font-family:'Sarabun','Tahoma','Inter',sans-serif;color:#1E2A3E;font-size:8pt}
        .page{page-break-after:always;break-after:page}.page:last-child{page-break-after:auto;break-after:auto}
        header{display:flex;justify-content:space-between;align-items:flex-end;gap:10px;border-bottom:1.5px solid #1E2A3E;padding-bottom:4px;margin-bottom:5px}
        h1{margin:0;font-size:13pt}header p{margin:2px 0 0;font-size:8pt;color:#475569}.meta{text-align:right;font-size:8pt;color:#475569;white-space:nowrap}
        table{width:100%;border-collapse:collapse;table-layout:fixed}
        col.c-act{width:62mm}col.c-sum{width:13mm}
        th,td{border:0.5pt solid #CBD5E1;padding:1.5px 1px;text-align:center;font-size:7.5pt;line-height:1.15;overflow:hidden}
        thead th{background:#F1F5F9;font-weight:700}thead th small{display:block;font-size:6pt;font-weight:400;color:#64748B}
        th.act{text-align:left;padding:1.5px 4px;font-weight:600;word-break:break-word}
        thead th.act{font-weight:700}
        .sum{background:#F8FAFC;font-weight:700;text-align:right;padding-right:3px}
        .off{background:#E2E8F0}thead th.over{background:#FEE2E2;color:#B91C1C}
        tbody td:not(.sum):not(:empty){font-weight:700;color:#1D4ED8}
        tfoot th,tfoot td{background:#F1F5F9;font-weight:700}tfoot tr.total th,tfoot tr.total td{border-top:1.2pt solid #475569}
        tfoot tr.total td.over{background:#FEE2E2;color:#B91C1C}
        tr.spare td.pos{color:#166534}tr.spare td.neg{color:#B91C1C;background:#FEE2E2}
        tr{page-break-inside:avoid;break-inside:avoid}
        .empty{padding:10px;color:#64748B}
        .legend{margin-top:5px;font-size:7pt;color:#475569}
        .sign{display:flex;justify-content:space-around;margin-top:14mm;font-size:8pt;text-align:center}.sign span{display:block;width:55mm;border-bottom:0.6pt dotted #1E2A3E;margin:0 auto 3px}.sign small{color:#64748B}
        footer{margin-top:4px;font-size:6.5pt;color:#94A3B8;text-align:right}
      </style></head><body>${pages.map(pageHtml).join('')}</body></html>`;
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden','true');
      frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      const pageTitle = document.title;
      let cleaned = false;
      const cleanup = () => {
        if(cleaned) return;
        cleaned = true;
        document.title = pageTitle;
        setTimeout(()=>frame.remove(), 500);
      };
      frame.addEventListener('load',()=>{
        const win = frame.contentWindow;
        win.addEventListener('afterprint', cleanup);
        document.title = title;
        win.focus();
        win.print();
        setTimeout(cleanup, 60000);
      },{once:true});
      frame.srcdoc = html;
      document.body.appendChild(frame);
    }
    function timesheetColWidth(){
      let stored = NaN;
      try{ stored = Number(localStorage.getItem(TS_COL_KEY)); }catch(error){}
      return Number.isFinite(stored) && stored >= TS_COL_MIN && stored <= TS_COL_MAX ? Math.round(stored) : TS_COL_DEFAULT;
    }
    function bindTimesheetResizer(dialog){
      const table = dialog.querySelector('.rp-timesheet');
      const handle = table && table.querySelector('.rp-ts-resizer');
      if(!handle) return;
      const apply = (width, persist) => {
        const value = Math.round(Math.min(TS_COL_MAX, Math.max(TS_COL_MIN, width)));
        table.style.setProperty('--rp-ts-col', value + 'px');
        syncSumLeft();
        handle.setAttribute('aria-valuenow', String(value));
        if(persist){ try{ localStorage.setItem(TS_COL_KEY, String(value)); }catch(error){} }
        return value;
      };
      const syncSumLeft = () => table.style.setProperty('--rp-ts-sum-left', table.querySelector('thead th').getBoundingClientRect().width + 'px');
      syncSumLeft();
      handle.addEventListener('pointerdown',event=>{
        event.preventDefault();
        const startX = event.clientX, startWidth = Number(handle.getAttribute('aria-valuenow'));
        handle.setPointerCapture(event.pointerId);
        handle.classList.add('active');
        const move = e => apply(startWidth + e.clientX - startX, false);
        const end = e => {
          apply(startWidth + e.clientX - startX, true);
          handle.classList.remove('active');
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      });
      handle.addEventListener('dblclick',()=>apply(TS_COL_DEFAULT, true));
      handle.addEventListener('keydown',event=>{
        const step = event.shiftKey ? 50 : 20;
        const current = Number(handle.getAttribute('aria-valuenow'));
        if(event.key === 'ArrowLeft'){ event.preventDefault(); apply(current - step, true); }
        else if(event.key === 'ArrowRight'){ event.preventDefault(); apply(current + step, true); }
        else if(event.key === 'Home'){ event.preventDefault(); apply(TS_COL_DEFAULT, true); }
      });
    }
    function editAssignment(id){
      const record = assignments.find(row=>String(row.id)===id);
      if(!record){ showToast('ไม่พบ Assignment ที่ต้องการแก้ไข',true); return; }
      openAssignmentDialog(record);
    }
    // Linear ramp 150% → 50% of the average (or reverse); total = average × days.
    // Integer averages stay whole numbers (largest-remainder rounding), otherwise 2 decimals.
    function shapedQuantities(count, average, shape){
      if(!(count > 0) || !(average > 0)) return Array(Math.max(count,0)).fill(0);
      const scale = Number.isInteger(average) ? 1 : 100;
      const weights = Array.from({length:count},(_,index)=>{
        if(shape !== 'front' && shape !== 'back' || count === 1) return 1;
        const t = index / (count - 1);
        return shape === 'front' ? 1.5 - t : .5 + t;
      });
      const weightSum = weights.reduce((sum,value)=>sum + value,0);
      const totalUnits = Math.round(average * count * scale);
      const raw = weights.map(weight=>totalUnits * weight / weightSum);
      const units = raw.map(Math.floor);
      let remainder = totalUnits - units.reduce((sum,value)=>sum + value,0);
      raw.map((value,index)=>({index, fraction:value - units[index]}))
        .sort((a,b)=>b.fraction - a.fraction || (shape === 'back' ? b.index - a.index : a.index - b.index))
        .forEach(item=>{ if(remainder > 0){ units[item.index]++; remainder--; } });
      return units.map(value=>value / scale);
    }
    function openDailyQuantityDialog(resourceId, taskCode, assignmentId, afterClose){
      const resource = resources.find(row=>String(row.id)===String(resourceId));
      const group = assignments.filter(item=>String(item.resource_id)===String(resourceId) && item.status !== 'Cancelled' &&
        (taskCode ? String(item.task_code || '').trim() === taskCode : String(item.id) === String(assignmentId)));
      if(!resource || !group.length){ showToast('ไม่พบ Assignment ที่ต้องการแก้ไข',true); return; }
      const sorted = group.slice().sort(compareAssignmentPeriods);
      const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
      const task = taskCode ? tasks.find(item=>String(detectTaskDates(item).code).trim() === taskCode) : null;
      const taskDates = task ? detectTaskDates(task) : {};
      const starts = sorted.map(row=>row.start_date).concat(isDate(taskDates.start) ? [taskDates.start] : []).sort();
      const ends = sorted.map(row=>row.end_date).concat(isDate(taskDates.end) ? [taskDates.end] : []).sort();
      const spanStart = starts[0], spanEnd = ends[ends.length - 1];
      const dates = datesBetween(spanStart, spanEnd);
      if(dates.length > 400){ showToast('ช่วงวันที่ยาวเกิน 400 วัน — กรุณาแก้ผ่านฟอร์ม Assignment',true); return; }
      const own = new Map();
      sorted.forEach(row=>datesBetween(row.start_date,row.end_date).forEach(date=>own.set(date,(own.get(date) || 0) + numberValue(row.planned_qty))));
      const groupIds = new Set(sorted.map(row=>String(row.id)));
      const otherLoad = buildDailyLoad([resource], assignments.filter(row=>!groupIds.has(String(row.id))), spanStart, spanEnd);
      const other = date => otherLoad.get(String(resource.id) + '|' + date)?.quantity || 0;
      const capacity = numberValue(resource.capacity);
      const first = sorted[0];
      const title = (first.activity_name || taskCode || '-') + (taskCode && taskCode !== first.activity_name ? ' (' + taskCode + ')' : '');
      const inSpan = new Set(dates);
      let cells = '';
      for(let week = mondayOf(spanStart); week <= spanEnd; week = addDays(week,7)){
        for(let offset = 0; offset < 7; offset++){
          const date = addDays(week,offset);
          cells += inSpan.has(date)
            ? `<label class="rp-day"><span>${date.slice(8)}/${date.slice(5,7)}</span><input type="number" min="0" step="any" data-date="${date}" value="${own.get(date) ? esc(own.get(date)) : ''}" placeholder="0" aria-label="${date}"><small data-load="${date}"></small></label>`
            : '<span class="rp-day rp-day-empty"></span>';
        }
      }
      const dialog = openDialog('แก้จำนวนรายวัน — ' + resource.name, `
        <form class="rp-form" id="rpDailyQtyForm"><div class="rp-form-error" id="rpDialogError"></div>
          <div class="rp-note" style="margin:0 0 8px"><b>${esc(title)}</b> · ${esc(spanStart)} → ${esc(spanEnd)} · Capacity ${fmt(capacity)} ${esc(resource.unit || '')}/วัน${task ? ' · ช่วงรวมวันที่ของ Activity' : ''}${taskCode && openLinkedActivity && !viewOnly ? ` <button type="button" class="rp-gantt-link" id="rpOpenGantt" title="ปิดหน้าต่างนี้แล้วเปิด Activity ${esc(taskCode)} ใน Project Schedule (Gantt)">📅 แก้แผนใน Gantt ↗</button>` : ''}</div>
          <div class="rp-daily-fill">
            <div class="rp-field"><label>จาก</label><input type="date" id="rpFillFrom" min="${spanStart}" max="${spanEnd}" value="${spanStart}"></div>
            <div class="rp-field"><label>ถึง</label><input type="date" id="rpFillTo" min="${spanStart}" max="${spanEnd}" value="${spanEnd}"></div>
            <div class="rp-field"><label>รูปแบบ</label><select id="rpFillShape" title="Front-Loaded = มากช่วงต้นแล้วลดลง · Back-Loaded = น้อยช่วงต้นแล้วเพิ่มขึ้น (ยอดรวมเท่ากับจำนวนเฉลี่ย × จำนวนวัน)">
              <option value="uniform">เท่ากันทุกวัน</option><option value="front">Front-Loaded ↘</option><option value="back">Back-Loaded ↗</option></select></div>
            <div class="rp-field"><label id="rpFillQtyLabel">จำนวน/วัน</label><input type="number" id="rpFillQty" min="0" step="any" value="${esc(first.planned_qty)}"></div>
            <button class="rp-btn" type="button" id="rpFillApply">ใส่ค่าช่วงนี้</button>
            <span class="rp-note" id="rpFillHint" style="margin:0 0 6px"></span>
          </div>
          <div class="rp-daily-grid">${['จ','อ','พ','พฤ','ศ','ส','อา'].map(day=>`<b>${day}</b>`).join('')}${cells}</div>
          <div class="rp-note">เว้นว่างหรือ 0 = ไม่เข้างาน · ตัวเลขเล็กใต้ช่อง = รวมทุก Assignment ของ Resource นี้ / Capacity (แดง = เกิน)</div>
          <div class="rp-daily-preview" id="rpSplitPreview"></div>
          <div class="rp-form-actions"><button class="rp-btn" type="button" data-close>ยกเลิก</button><button class="rp-btn primary" type="submit">Save &amp; Split Assignments</button></div>
        </form>`);
      dialog.classList.add('rp-dialog-wide');
      const inputs = [...dialog.querySelectorAll('input[data-date]')];
      const readDays = () => inputs.map(input=>({date:input.dataset.date, quantity:numberValue(input.value)}));
      const template = {resource_id:first.resource_id, task_code:first.task_code || null, activity_name:first.activity_name, status:first.status || 'Planned', notes:first.notes || null};
      const refresh = () => {
        inputs.forEach(input=>{
          const date = input.dataset.date, total = other(date) + numberValue(input.value);
          const load = dialog.querySelector(`[data-load="${date}"]`);
          load.textContent = total ? `${fmt(total)}/${fmt(capacity)}` : '';
          load.classList.toggle('over', capacity > 0 && total > capacity + 1e-9);
        });
        const segments = splitDailyQuantities(readDays());
        const plan = planAssignmentSplit(sorted, segments, template);
        dialog.querySelector('#rpSplitPreview').innerHTML = `<b>ผลหลังบันทึก: ${segments.length} Assignment</b>` +
          (segments.length ? '<ol>' + segments.map((seg,index)=>`<li>Seq ${index+1}: ${seg.start_date} → ${seg.end_date} · ${fmt(seg.planned_qty)} ${esc(resource.unit || '')}/วัน</li>`).join('') + '</ol>' : '<div>ไม่มีวันเข้างาน — Assignment เดิมจะถูกลบทั้งหมด</div>') +
          `<div class="rp-note">แก้ไข ${plan.updates.length} · เพิ่ม ${plan.inserts.length} · ลบ ${plan.deletes.length} · ไม่เปลี่ยน ${plan.unchanged}</div>`;
      };
      dialog.addEventListener('input',event=>{ if(event.target.matches('input[data-date]')) refresh(); });
      dialog.querySelector('#rpFillApply').addEventListener('click',()=>{
        const from = dialog.querySelector('#rpFillFrom').value, to = dialog.querySelector('#rpFillTo').value;
        const qty = dialog.querySelector('#rpFillQty').value;
        if(!isDate(from) || !isDate(to) || to < from){ showFormError('ช่วงวันที่ไม่ถูกต้อง'); return; }
        const targets = inputs.filter(input=>input.dataset.date >= from && input.dataset.date <= to);
        const values = shapedQuantities(targets.length, numberValue(qty), dialog.querySelector('#rpFillShape').value);
        targets.forEach((input,index)=>{ input.value = values[index] > 0 ? String(values[index]) : ''; });
        refresh();
      });
      const updateFillHint = () => {
        const shaped = dialog.querySelector('#rpFillShape').value !== 'uniform';
        dialog.querySelector('#rpFillQtyLabel').textContent = shaped ? 'เฉลี่ย/วัน' : 'จำนวน/วัน';
        const from = dialog.querySelector('#rpFillFrom').value, to = dialog.querySelector('#rpFillTo').value;
        const days = isDate(from) && isDate(to) && to >= from ? inputs.filter(input=>input.dataset.date >= from && input.dataset.date <= to).length : 0;
        const values = shapedQuantities(days, numberValue(dialog.querySelector('#rpFillQty').value), dialog.querySelector('#rpFillShape').value);
        const total = values.reduce((sum,value)=>sum + value,0);
        dialog.querySelector('#rpFillHint').textContent = days
          ? `${days} วัน · รวม ${fmt(total)} ${resource.unit || ''}-วัน` + (shaped ? ` · ${fmt(values[0])} → ${fmt(values[values.length - 1])}/วัน` : '')
          : '';
      };
      ['#rpFillFrom','#rpFillTo','#rpFillQty','#rpFillShape'].forEach(selector=>{
        const element = dialog.querySelector(selector);
        element.addEventListener('input',updateFillHint);
        element.addEventListener('change',updateFillHint);
      });
      updateFillHint();
      const returnBack = () => { if(afterClose) afterClose(); };
      const initialDays = JSON.stringify(readDays());
      dialog.querySelector('#rpOpenGantt')?.addEventListener('click',async()=>{
        if(JSON.stringify(readDays()) !== initialDays && !window.confirm('จำนวนรายวันที่แก้ไว้ยังไม่ได้บันทึก — ออกไปหน้า Gantt โดยไม่บันทึก?')) return;
        closeDialog();
        try{ await openLinkedActivity(taskCode); }
        catch(error){ showToast('เปิด Activity ไม่สำเร็จ: ' + error.message,true); }
      });
      dialog.querySelector('[data-close]').addEventListener('click',()=>{ closeDialog(); returnBack(); });
      dialog.querySelector('.rp-dialog-close').addEventListener('click',returnBack);
      dialog.addEventListener('cancel',returnBack);
      dialog.querySelector('form').addEventListener('submit',async event=>{
        event.preventDefault();
        if(inputs.some(input=>input.value !== '' && !(Number(input.value) >= 0))){ showFormError('จำนวนต้องไม่ติดลบ'); return; }
        const segments = splitDailyQuantities(readDays());
        const plan = planAssignmentSplit(sorted, segments, template);
        if(!plan.updates.length && !plan.inserts.length && !plan.deletes.length){ closeDialog(); showToast('ไม่มีการเปลี่ยนแปลง'); returnBack(); return; }
        if(!window.confirm(`บันทึกจำนวนรายวัน: ${title}\nได้ ${segments.length} Assignment\n\nแก้ไข ${plan.updates.length} · เพิ่ม ${plan.inserts.length} · ลบ ${plan.deletes.length}\n\nดำเนินการตอนนี้?`)) return;
        const submit = event.currentTarget.querySelector('[type="submit"]');
        submit.disabled = true;
        try{
          for(const {id,...values} of plan.updates) await api('resource_planning_assignments','PATCH',values,'?id=eq.'+encodeURIComponent(id));
          for(const row of plan.inserts) await api('resource_planning_assignments','POST',row);
          for(const id of plan.deletes) await api('resource_planning_assignments','DELETE',undefined,'?id=eq.'+encodeURIComponent(id));
          closeDialog();
          showToast(`บันทึกแล้ว — ${segments.length} Assignment`);
          await loadData();
                    returnBack();
        }catch(error){
          closeDialog();
          showToast('บันทึกไม่สำเร็จ (บางรายการอาจถูกบันทึกไปแล้ว — โหลดข้อมูลใหม่แล้ว): ' + error.message,true);
          await loadData();
                    returnBack();
        }
      });
      refresh();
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

  const api = {datesBetween,buildDailyLoad,summarizeByWeek,sumResourceDays,resourceActivePeriods,calculateManDaysByTask,buildOverloadTimeline,buildResourceTimesheet,splitTimesheetPages,detectTaskDates,linkedAssignmentDateUpdates,parseResourceImportRows,parseAssignmentImportRows,resolveAssignmentImportIds,splitDailyQuantities,planAssignmentSplit,createRenderer};
  root.ResourcePlanning = api;
  if(typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
