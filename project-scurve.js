(function(root){
  'use strict';

  // ===================================================================================
  // S-Curve (Overall Progress): planned curve from the MS Project schedule saved by the
  // Gantt module (ms_project_schedules 'main') + weekly Actual % entered by hand.
  // ===================================================================================
  const gantt = root.MsProjectGantt || (typeof require === 'function' ? require('./ms-project-gantt.js') : null);
  const DAY_MS = 86400000;
  const WEEKDAYS = ['อาทิตย์','จันทร์','อังคาร','พุธ','พฤหัสบดี','ศุกร์','เสาร์'];
  const weekdayOf = day => ((day % 7) + 7 + 4) % 7; // 1970-01-01 was a Thursday
  const round2 = value => Math.round(value * 100) / 100;

  // Fraction (0..1) of a task's working days completed by the end of `day`.
  function fractionDone(cal, startIso, finishIso, milestone, day){
    if(!gantt.isIsoDate(startIso)) return 0;
    const s = gantt.toDayNum(startIso);
    const f = gantt.isIsoDate(finishIso) ? Math.max(s, gantt.toDayNum(finishIso)) : s;
    if(day < s) return 0;
    const total = milestone ? 0 : cal.workdaysBetween(s, f);
    if(total <= 0) return day >= f ? 1 : 0;
    return Math.min(1, cal.workdaysBetween(s, Math.min(day, f)) / total);
  }

  // Leaf weights: Weight % entered in the Gantt (blank = 0) when any task has one; otherwise duration
  // (max(1, days)), the same weighting the Gantt uses to roll % Done up, so both stay on one scale.
  // Totals other than 100 are normalised by dividing by the sum.
  function prepare(model){
    const copy = JSON.parse(JSON.stringify(model));
    gantt.schedule(copy);
    const cal = gantt.makeCalendar(copy.calendar, copy.start);
    const leafTasks = copy.tasks.filter(task=>!task.summary);
    const byWeight = leafTasks.some(task=>Number(task.weight) > 0);
    const leaves = leafTasks.map(task=>({
      weight: byWeight ? (Number(task.weight) > 0 ? Number(task.weight) : 0) : Math.max(1, Number(task.span) || 0),
      milestone: !!task.milestone,
      start: task.start, finish: task.finish,
      bStart: gantt.isIsoDate(task.bStart) ? task.bStart : task.start,
      bFinish: gantt.isIsoDate(task.bFinish) ? task.bFinish : task.finish,
      pct: Math.max(0, Math.min(100, Number(task.pct) || 0))
    }));
    const rawTotal = leaves.reduce((sum, leaf)=>sum + leaf.weight, 0);
    const totalWeight = rawTotal || 1;
    return {model: copy, cal, leaves, totalWeight, byWeight, weightTotal: byWeight ? round2(rawTotal) : null};
  }

  function weightBasis(model){
    const {byWeight, weightTotal} = prepare(model);
    return {byWeight, weightTotal};
  }

  function overallPct(model){
    const {leaves, totalWeight} = prepare(model);
    return round2(leaves.reduce((sum, leaf)=>sum + leaf.pct * leaf.weight, 0) / totalWeight);
  }

  function defaultCutoff(model){
    const {leaves} = prepare(model);
    const first = leaves.flatMap(leaf=>[leaf.start, leaf.bStart]).filter(gantt.isIsoDate).sort()[0] || model.start;
    return weekdayOf(gantt.toDayNum(first) + 6); // first week = 7 full days from the first task
  }

  // Weekly cumulative Plan (baseline dates) and Forecast (current dates) in %.
  function computeWeeks(model, cutoff, extraWeekEnds){
    const {cal, leaves, totalWeight} = prepare(model);
    const days = leaves.flatMap(leaf=>[leaf.start, leaf.finish, leaf.bStart, leaf.bFinish]).filter(gantt.isIsoDate).map(gantt.toDayNum);
    (extraWeekEnds || []).filter(gantt.isIsoDate).forEach(iso=>days.push(gantt.toDayNum(iso)));
    if(!days.length) return [];
    const minDay = Math.min(...days), maxDay = Math.max(...days);
    const weekday = Number.isInteger(cutoff) && cutoff >= 0 && cutoff <= 6 ? cutoff : weekdayOf(minDay + 6);
    const firstEnd = minDay + ((weekday - weekdayOf(minDay) + 7) % 7);
    const curve = (day, key) => 100 * leaves.reduce((sum, leaf)=>
      sum + leaf.weight * fractionDone(cal, key === 'plan' ? leaf.bStart : leaf.start, key === 'plan' ? leaf.bFinish : leaf.finish, leaf.milestone, day), 0) / totalWeight;
    const weeks = [];
    let prevPlan = 0, prevForecast = 0;
    for(let end = firstEnd, index = 1; end - 7 < maxDay; end += 7, index++){
      const plan = round2(curve(end, 'plan')), forecast = round2(curve(end, 'forecast'));
      weeks.push({index, from: gantt.toIso(end - 6), end: gantt.toIso(end), plan, planWeek: round2(plan - prevPlan), forecast, forecastWeek: round2(forecast - prevForecast)});
      prevPlan = plan; prevForecast = forecast;
    }
    return weeks;
  }

  // ===================================================================================
  // UI
  // ===================================================================================
  const STORAGE_TABLE = 'project_scurve';
  const SCHEDULE_TABLE = 'ms_project_schedules';
  const DOC_ID = 'main';
  const DRAFT_KEY = 'srh_scurve_draft';
  const GANTT_DRAFT_KEY = 'srh_msp_gantt_draft';

  function injectStyles(){
    if(typeof document === 'undefined' || document.getElementById('scvStyles')) return;
    const style = document.createElement('style');
    style.id = 'scvStyles';
    style.textContent = `
      .scv-toolbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px;}
      .scv-toolbar .btn{padding:6px 10px;font-size:12px;flex:0 0 auto;}
      .scv-toolbar select{font:inherit;font-size:12px;padding:5px 6px;border:1px solid var(--line);border-radius:6px;}
      .scv-toolbar label{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);}
      .scv-info{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:var(--muted);margin-bottom:10px;}
      .scv-info b{color:var(--charcoal);}
      .scv-dirty{color:#B45309;font-weight:700;}
      .scv-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:10px;}
      .scv-kpi{border:1px solid var(--line);border-radius:8px;background:#fff;padding:10px 12px;}
      .scv-kpi .v{font-size:22px;font-weight:800;font-family:var(--mono);color:var(--charcoal);}
      .scv-kpi .l{font-size:11px;color:var(--muted);}
      .scv-chart{position:relative;height:360px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:10px;margin-bottom:10px;}
      .scv-table-wrap{max-height:calc(100vh - 260px);min-height:300px;overflow:auto;border:1px solid var(--line);border-radius:8px;background:#fff;}
      .scv-table{width:100%;border-collapse:separate;border-spacing:0;font-size:12px;}
      .scv-table th{position:sticky;top:0;z-index:2;background:#EEF2F7;border-bottom:1px solid var(--line);padding:8px 6px;font-size:11px;font-weight:800;color:var(--charcoal);text-align:center;white-space:normal;line-height:1.25;}
      .scv-table td{border-bottom:1px solid #EEF1F4;padding:3px 6px;white-space:nowrap;}
      .scv-table td:first-child{position:sticky;left:0;z-index:1;background:#fff;}
      .scv-table th:first-child{left:0;z-index:3;}
      .scv-table td.num{text-align:right;font-family:var(--mono);font-size:11.5px;}
      .scv-table tr.cur td{background:#FFFBEB;}
      .scv-table tr.cur td:first-child{box-shadow:inset 3px 0 0 #F59E0B;}
      .scv-table tr.sel td{background:#DBEAFE;}
      .scv-table tr.sel td:first-child{box-shadow:inset 3px 0 0 #2563EB;}
      .scv-table tbody tr{cursor:pointer;}
      .scv-table input{font:inherit;border:1px solid var(--line);border-radius:5px;padding:4px 6px;box-sizing:border-box;}
      .scv-table input.act{width:72px;text-align:right;font-family:var(--mono);}
      .scv-table input.act:focus,.scv-table input.note:focus{outline:none;border-color:var(--progress);box-shadow:0 0 0 2px rgba(37,99,235,.15);}
      .scv-table input.act.bad{border-color:var(--danger);background:#FEF2F2;}
      .scv-table input.ovr{width:72px;text-align:right;font-family:var(--mono);background:transparent;border-style:dashed;}
      .scv-table input.ovr:focus{outline:none;border-style:solid;border-color:var(--progress);background:#fff;}
      .scv-table input.ovr.manual{background:#FEF3C7;border:1px solid #F59E0B;font-weight:700;}
      .scv-table input.ovr.bad{border-color:var(--danger);background:#FEF2F2;}
      .scv-table input.ovr.plan{color:#2563EB;} .scv-table input.ovr.fc{color:#D97706;}
      .scv-table input.ovr::placeholder{color:inherit;opacity:.75;}
      .scv-table input.note{width:100%;min-width:120px;}
      .scv-pos{color:#15803D;font-weight:700;} .scv-neg{color:var(--danger);font-weight:700;}
      .scv-help{margin-top:8px;font-size:11px;color:var(--muted);line-height:1.6;}
      ${gantt.LOCAL_STORE_CSS}
    `;
    document.head.appendChild(style);
  }

  function render(container, context){
    injectStyles();
    const esc = context.escapeHtml;
    const toast = (message, isError) => context.showToast ? context.showToast(message, isError) : null;
    const ChartLib = context.Chart || root.Chart;
    const today = () => context.todayISO ? context.todayISO() : new Date().toISOString().slice(0,10);
    const userName = () => { const user = typeof context.getUser === 'function' ? context.getUser() : null; return user ? (user.full_name || user.username || '') : ''; };
    const endpoint = context.url + '/rest/v1/' + STORAGE_TABLE;
    // Ver.2: Plan/Forecast can be overridden per week; stored in its own document so V1 is untouched.
    const V2 = context.version === 2;
    const docId = V2 ? 'v2' : DOC_ID;
    const draftKey = V2 ? DRAFT_KEY + '_v2' : DRAFT_KEY;

    let model = null, scheduleSource = '', scheduleSavedAt = null;
    let doc = {cutoff: null, entries: {}};
    let weeks = [];
    let dirty = false, serverAvailable = true, lastSaved = null;
    let chart = null, rootRef = null;
    let selectedWeek = null; // week-end ISO of the row the user last clicked; null = current week
    let basis = null;        // {byWeight, weightTotal} of the current schedule
    function weightInfoHtml(){
      if(!basis) return '';
      if(!basis.byWeight) return '<span title="ยังไม่ได้กรอก Weight % ใน Gantt">น้ำหนัก: ระยะเวลา (ยังไม่กรอก Weight %)</span>';
      if(Math.abs(basis.weightTotal - 100) < 0.005) return '<span>น้ำหนัก: <b>Weight %</b> (รวม 100%)</span>';
      return `<span class="scv-dirty" title="ระบบปรับสัดส่วนให้รวมเป็น 100% อัตโนมัติ">⚠ Weight % ใน Gantt รวม ${basis.weightTotal}% (ปรับสัดส่วนเป็น 100% ให้อัตโนมัติ)</span>`;
    }

    const isGone = () => rootRef && !container.contains(rootRef);
    const valueOf = (key, field) => { const entry = doc.entries[key]; return entry && Number.isFinite(entry[field]) ? entry[field] : null; };
    const actualOf = key => valueOf(key, 'actual');
    const isEmptyEntry = entry => !entry || (!Number.isFinite(entry.actual) && !Number.isFinite(entry.plan) && !Number.isFinite(entry.forecast) && !(entry.note || '').trim());
    const hasOverrides = () => Object.keys(doc.entries).some(key=>valueOf(key, 'plan') !== null || valueOf(key, 'forecast') !== null);
    const hasActuals = () => Object.keys(doc.entries).some(key=>actualOf(key) !== null);
    const fmt = value => value === null || value === undefined || !Number.isFinite(value) ? '' : value.toFixed(2);
    const signed = value => value === null ? '' : `<span class="${value >= 0 ? 'scv-pos' : 'scv-neg'}">${value > 0 ? '+' : ''}${value.toFixed(2)}</span>`;

    function markDirty(){
      dirty = true;
      try{ localStorage.setItem(draftKey, JSON.stringify({savedAt:new Date().toISOString(), doc})); }catch(e){}
    }
    function recompute(){
      const keys = Object.keys(doc.entries).filter(key=>!isEmptyEntry(doc.entries[key]));
      weeks = computeWeeks(model, doc.cutoff, keys);
      basis = weightBasis(model);
      if(!V2) return;
      // Typed Plan/Forecast (cumulative) replace the Gantt-derived values for that week; weekly increments follow the effective values.
      let prevPlan = 0, prevForecast = 0;
      weeks.forEach(week=>{
        week.planAuto = week.plan; week.forecastAuto = week.forecast;
        const plan = valueOf(week.end, 'plan'), forecast = valueOf(week.end, 'forecast');
        week.planManual = plan !== null; week.forecastManual = forecast !== null;
        if(plan !== null) week.plan = plan;
        if(forecast !== null) week.forecast = forecast;
        week.planWeek = round2(week.plan - prevPlan); week.forecastWeek = round2(week.forecast - prevForecast);
        prevPlan = week.plan; prevForecast = week.forecast;
      });
    }
    // Per-week derived values: actual increment vs. the previous entered week, variance, SPI.
    function derived(){
      let prev = 0;
      return weeks.map(week=>{
        const actual = actualOf(week.end);
        const out = {actual, actualWeek: actual === null ? null : round2(actual - prev), variance: actual === null ? null : round2(actual - week.plan)};
        if(actual !== null) prev = actual;
        return out;
      });
    }
    function currentWeekIndex(){
      const t = today();
      const index = weeks.findIndex(week=>week.from <= t && t <= week.end);
      if(index >= 0) return index;
      return weeks.length && t > weeks[weeks.length - 1].end ? weeks.length - 1 : 0;
    }

    // ---------- loading / saving ----------
    async function loadSchedule(){
      try{
        const response = await fetch(context.url + '/rest/v1/' + SCHEDULE_TABLE + '?id=eq.' + DOC_ID + '&select=data,source_file,updated_at', {headers:context.headers});
        if(!response.ok) throw new Error(String(response.status));
        const row = (await response.json())[0];
        if(row && row.data && Array.isArray(row.data.tasks) && row.data.tasks.length){
          model = row.data; scheduleSource = row.source_file || model.sourceFile || ''; scheduleSavedAt = row.updated_at; return;
        }
      }catch(e){}
      try{
        const draft = JSON.parse(localStorage.getItem(GANTT_DRAFT_KEY) || 'null');
        if(draft && draft.model && Array.isArray(draft.model.tasks) && draft.model.tasks.length){
          model = draft.model; scheduleSource = (model.sourceFile || '') + ' (ฉบับร่างในเครื่อง)'; scheduleSavedAt = draft.savedAt;
        }
      }catch(e){}
    }
    async function fetchDocRecord(id){
      const response = await fetch(endpoint + '?id=eq.' + id + '&select=*', {headers:context.headers});
      if(!response.ok) throw new Error(String(response.status));
      return (await response.json())[0] || null;
    }
    async function loadDoc(){
      let record = null, seed = null;
      try{
        record = await fetchDocRecord(docId);
        // First open of Ver.2: start from the Actual % already entered in V1.
        if(V2 && !record) seed = await fetchDocRecord(DOC_ID);
        serverAvailable = true;
      }catch(e){ serverAvailable = false; }
      let draft = null;
      try{ draft = JSON.parse(localStorage.getItem(draftKey) || 'null'); }catch(e){}
      const useDraft = draft && draft.doc && (!record || !record.updated_at || draft.savedAt > record.updated_at) &&
        (!record || confirm('พบข้อมูล S-Curve ฉบับร่างที่ยังไม่ได้บันทึก (' + String(draft.savedAt).slice(0,16).replace('T',' ') + ') ต้องการเปิดฉบับร่างนี้หรือไม่?\n(กด Cancel เพื่อเปิดฉบับที่บันทึกไว้ในระบบ)'));
      const source = useDraft ? draft.doc : record ? record.data : seed && seed.data;
      if(source){
        doc = {cutoff: Number.isInteger(source.cutoff) ? source.cutoff : null, entries: source.entries && typeof source.entries === 'object' ? JSON.parse(JSON.stringify(source.entries)) : {}};
      }
      dirty = !!useDraft || (!record && !!(seed && seed.data));
      if(record && !useDraft){ lastSaved = record.updated_at; try{ localStorage.removeItem(draftKey); }catch(e){} }
    }
    async function save(){
      const button = container.querySelector('#scvSave');
      if(button){ button.disabled = true; button.textContent = 'กำลังบันทึก...'; }
      const record = {id:docId, data:doc, updated_at:new Date().toISOString(), updated_by:userName() || null};
      try{
        const response = await fetch(endpoint + '?on_conflict=id', {method:'POST', headers:{...context.headers, 'Prefer':'resolution=merge-duplicates,return=minimal'}, body:JSON.stringify(record)});
        if(!response.ok) throw new Error(await response.text());
        serverAvailable = true; dirty = false; lastSaved = record.updated_at;
        try{ localStorage.removeItem(draftKey); }catch(e){}
        toast(V2 ? 'บันทึก S-Curve Ver.2 แล้ว' : 'บันทึก Actual % รายสัปดาห์แล้ว');
      }catch(error){
        serverAvailable = false;
        toast('บันทึกขึ้น Supabase ไม่สำเร็จ (เก็บฉบับร่างไว้ในเครื่องแล้ว): ' + String(error.message).slice(0,160), true);
      }
      if(button){ button.disabled = false; button.textContent = '💾 บันทึก'; }
      drawInfo();
    }

    // ---------- drawing ----------
    function drawInfo(){
      const box = container.querySelector('#scvInfo');
      if(!box) return;
      box.innerHTML = `<span>📁 <b>${esc(model.name || 'Project')}</b></span>
        <span>แผนจาก: <b>${esc(scheduleSource || 'Gantt Chart (MS Project)')}</b>${scheduleSavedAt ? ' · อัปเดต ' + esc(String(scheduleSavedAt).slice(0,16).replace('T',' ')) : ''}</span>
        <span>${weeks.length} สัปดาห์ (${esc(weeks[0] ? weeks[0].from : '-')} → ${esc(weeks.length ? weeks[weeks.length - 1].end : '-')})</span>
        ${weightInfoHtml()}
        <span class="${dirty ? 'scv-dirty' : ''}">${dirty ? '● ยังไม่ได้บันทึก' : '✓ บันทึกแล้ว' + (lastSaved ? ' ' + esc(String(lastSaved).slice(0,16).replace('T',' ')) : '')}</span>
        ${serverAvailable ? '' : '<span class="scv-dirty">⚠ เชื่อมตาราง project_scurve ไม่ได้ — รัน supabase/project_scurve.sql ใน Supabase (ระหว่างนี้เก็บฉบับร่างในเครื่อง)</span>'}`;
      const describe = v=>{
        const entries = v && v.doc && v.doc.entries ? Object.values(v.doc.entries) : [];
        const count = field => entries.filter(e=>Number.isFinite(e[field])).length;
        return [count('actual') ? 'Actual ' + count('actual') + ' สัปดาห์' : '', count('plan') ? 'Plan ' + count('plan') : '', count('forecast') ? 'Forecast ' + count('forecast') : ''].filter(Boolean).join(', ') || 'ไม่มีค่าที่กรอก';
      };
      gantt.renderLocalStore(container.querySelector('#scvLocal'), [
        {key:draftKey, label:`S-Curve${V2 ? ' Ver.2' : ''} ฉบับร่าง (หน้านี้)`, describe, warn: dirty ? 'ระวัง: ค่าที่กรอกอยู่ตอนนี้ยังไม่ได้บันทึก — ถ้าปิดหน้าโดยไม่กดบันทึก ค่าจะหาย' : ''},
        {key: V2 ? DRAFT_KEY : DRAFT_KEY + '_v2', label:`S-Curve${V2 ? ' (V1)' : ' Ver.2'} ฉบับร่าง`, describe}
      ], esc);
    }
    function drawKpis(rows){
      const box = container.querySelector('#scvKpis');
      if(!box) return;
      let at = -1;
      rows.forEach((row, index)=>{ if(row.actual !== null) at = index; });
      const asOf = at >= 0 ? at : currentWeekIndex();
      const week = weeks[asOf], row = rows[asOf];
      const spi = row && row.actual !== null && week.plan > 0 ? row.actual / week.plan : null;
      box.innerHTML = week ? `
        <div class="scv-kpi"><div class="v">W${week.index}</div><div class="l">ณ สัปดาห์ ${esc(week.from)} → ${esc(week.end)}${at >= 0 ? ' (Actual ล่าสุด)' : ''}</div></div>
        <div class="scv-kpi"><div class="v" style="color:#2563EB;">${fmt(week.plan)}%</div><div class="l">Plan สะสม (Baseline)</div></div>
        <div class="scv-kpi"><div class="v" style="color:#D97706;">${fmt(week.forecast)}%</div><div class="l">Forecast สะสม (แผนปัจจุบัน)</div></div>
        <div class="scv-kpi"><div class="v" style="color:#0EA394;">${row.actual === null ? '-' : fmt(row.actual) + '%'}</div><div class="l">Actual สะสม</div></div>
        <div class="scv-kpi"><div class="v">${row.variance === null ? '-' : signed(row.variance) + '%'}</div><div class="l">Variance (Actual − Plan)</div></div>
        <div class="scv-kpi"><div class="v" style="color:${spi === null ? 'inherit' : spi >= 1 ? '#15803D' : 'var(--danger)'};">${spi === null ? '-' : spi.toFixed(2)}</div><div class="l">SPI (Actual ÷ Plan)</div></div>` : '';
    }
    function drawChart(rows){
      const canvas = container.querySelector('#scvCanvas');
      if(chart){ chart.destroy(); chart = null; }
      if(!canvas || !ChartLib) return;
      const lastActual = rows.reduce((last, row, index)=>row.actual !== null ? index : last, -1);
      const current = currentWeekIndex();
      const currentLine = {
        id:'scvCurrentWeek',
        afterDatasetsDraw(c){
          const x = c.scales.x.getPixelForValue(current);
          if(!Number.isFinite(x)) return;
          const g = c.ctx; g.save(); g.strokeStyle = '#DC2626'; g.setLineDash([5,4]); g.lineWidth = 1.5;
          g.beginPath(); g.moveTo(x, c.chartArea.top); g.lineTo(x, c.chartArea.bottom); g.stroke();
          g.setLineDash([]); g.fillStyle = '#DC2626'; g.font = '10px sans-serif'; g.fillText('สัปดาห์ปัจจุบัน', x + 4, c.chartArea.top + 10); g.restore();
        }
      };
      chart = new ChartLib(canvas, {
        data:{
          labels: weeks.map(week=>['W' + week.index, week.end.slice(5)]),
          datasets:[
            {type:'line', label:'Actual สะสม %', data: rows.map((row, i)=>i <= lastActual ? row.actual : null), borderColor:'#0EA394', backgroundColor:'rgba(14,163,148,.12)', fill:true, pointRadius:3, pointBackgroundColor:'#0EA394', borderWidth:2.5, tension:.2, spanGaps:true, yAxisID:'y', order:1},
            {type:'line', label:'Plan สะสม % (Baseline)', data: weeks.map(week=>week.plan), borderColor:'#2563EB', pointRadius: weeks.map(week=>week.planManual ? 3.5 : 0), pointBackgroundColor:'#FEF3C7', borderWidth:2, tension:.2, yAxisID:'y', order:2},
            {type:'line', label:'Forecast สะสม % (แผนปัจจุบัน)', data: weeks.map(week=>week.forecast), borderColor:'#F0A93B', borderDash:[8,4], pointRadius: weeks.map(week=>week.forecastManual ? 3.5 : 0), pointBackgroundColor:'#FEF3C7', borderWidth:2, tension:.2, yAxisID:'y', order:3},
            {type:'bar', label:'Plan รายสัปดาห์ %', data: weeks.map(week=>week.planWeek), backgroundColor:'rgba(37,99,235,.22)', yAxisID:'y1', order:5},
            {type:'bar', label:'Actual รายสัปดาห์ %', data: rows.map(row=>row.actualWeek), backgroundColor:'rgba(14,163,148,.45)', yAxisID:'y1', order:4}
          ]
        },
        options:{
          responsive:true, maintainAspectRatio:false, animation:false,
          interaction:{mode:'index', intersect:false},
          scales:{
            x:{ticks:{autoSkip:true, maxRotation:0, font:{size:10}}},
            y:{min:0, max:100, title:{display:true, text:'สะสม %'}, ticks:{callback:v=>v + '%'}},
            y1:{position:'right', beginAtZero:true, grid:{drawOnChartArea:false}, title:{display:true, text:'รายสัปดาห์ %'}, ticks:{callback:v=>v + '%'}}
          },
          plugins:{
            legend:{position:'top', labels:{boxWidth:14, font:{size:11}}},
            tooltip:{callbacks:{
              title: items => items.length ? 'W' + weeks[items[0].dataIndex].index + ' : ' + weeks[items[0].dataIndex].from + ' → ' + weeks[items[0].dataIndex].end : '',
              label: ctx => ctx.parsed.y === null ? null : ctx.dataset.label + ': ' + ctx.parsed.y.toFixed(2) + '%'
            }},
            datalabels:{display:false}
          }
        },
        plugins:[currentLine]
      });
    }
    function drawTable(rows){
      const body = container.querySelector('#scvBody');
      if(!body) return;
      const current = currentWeekIndex();
      body.innerHTML = weeks.map((week, i)=>{
        const row = rows[i], entry = doc.entries[week.end] || {};
        return `<tr data-week="${week.end}" class="${i === current ? 'cur' : ''}">
          <td style="text-align:center;font-weight:700;">W${week.index}</td>
          <td style="font-family:var(--mono);font-size:11.5px;">${esc(week.from)} → ${esc(week.end)}</td>
          <td class="num" data-out="planWeek">${fmt(week.planWeek)}</td>
          ${V2 ? `<td style="text-align:center;">${ovrInput(week, 'plan')}</td><td style="text-align:center;">${ovrInput(week, 'forecast')}</td>`
            : `<td class="num" style="color:#2563EB;font-weight:700;">${fmt(week.plan)}</td><td class="num" style="color:#D97706;">${fmt(week.forecast)}</td>`}
          <td style="text-align:center;"><input class="act" data-field="actual" inputmode="decimal" value="${row.actual === null ? '' : row.actual}" placeholder="-"></td>
          <td class="num" data-out="actualWeek">${fmt(row.actualWeek)}</td>
          <td class="num" data-out="variance">${signed(row.variance)}</td>
          <td><input class="note" data-field="note" value="${esc(entry.note || '')}" placeholder="หมายเหตุ"></td>
        </tr>`;
      }).join('');
    }
    // Blank input shows the Gantt value as placeholder; a typed value is highlighted as manual.
    function ovrInput(week, field){
      const manual = week[field + 'Manual'];
      const auto = week[field + 'Auto'];
      return `<input class="ovr ${field === 'plan' ? 'plan' : 'fc'} ${manual ? 'manual' : ''}" data-field="${field}" inputmode="decimal"
        value="${manual ? week[field] : ''}" placeholder="${fmt(auto)}" title="ค่าจาก Gantt: ${fmt(auto)}% · พิมพ์เพื่อกรอกทับ / ลบให้ว่างเพื่อกลับไปใช้ค่าจาก Gantt">`;
    }
    // Refresh only derived cells so the input the user is typing in keeps focus.
    function refreshDerived(){
      if(V2) recompute();
      const rows = derived();
      container.querySelectorAll('#scvBody tr[data-week]').forEach((tr, i)=>{
        tr.querySelector('[data-out="planWeek"]').innerHTML = fmt(weeks[i].planWeek);
        tr.querySelector('[data-out="actualWeek"]').innerHTML = fmt(rows[i].actualWeek);
        tr.querySelector('[data-out="variance"]').innerHTML = signed(rows[i].variance);
      });
      drawInfo(); drawKpis(rows); drawChart(rows);
      lockCutoff();
    }
    function lockCutoff(){
      const select = container.querySelector('#scvCutoff');
      if(select) select.disabled = hasActuals() || hasOverrides();
      const clear = container.querySelector('#scvClearOvr');
      if(clear) clear.disabled = !hasOverrides();
    }
    function drawAll(){
      if(isGone()){ if(chart){ chart.destroy(); chart = null; } return; }
      recompute();
      const rows = derived();
      drawInfo(); drawKpis(rows); drawTable(rows); drawChart(rows);
      const select = container.querySelector('#scvCutoff');
      if(select) select.value = String(doc.cutoff);
      lockCutoff();
      markSelected();
    }
    function targetWeek(){
      return weeks.find(week=>week.end === selectedWeek) || weeks[currentWeekIndex()];
    }
    function markSelected(){
      const target = targetWeek();
      container.querySelectorAll('#scvBody tr[data-week]').forEach(tr=>tr.classList.toggle('sel', !!selectedWeek && tr.dataset.week === selectedWeek));
      const button = container.querySelector('#scvPull');
      if(button && target){
        button.textContent = `📥 ดึง % จาก Gantt → W${target.index}`;
        button.title = `คำนวณ % Overall จาก % Done ของทุก Task ใน Gantt (ถ่วงน้ำหนักด้วย ${basis && basis.byWeight ? 'Weight %' : 'ระยะเวลา'}) แล้วใส่เป็น Actual ของ W${target.index} (${target.from} → ${target.end})\nคลิกแถวในตารางเพื่อเลือกสัปดาห์อื่น (ค่าเริ่มต้น = สัปดาห์ปัจจุบัน)`;
      }
    }

    const FIELD_LABEL = {actual:'Actual', plan:'Plan', forecast:'Forecast'};
    function setValue(key, field, raw, input){
      const text = String(raw).trim().replace('%','').replace(',', '.');
      const entry = doc.entries[key] || (doc.entries[key] = {actual:null, note:''});
      if(text === ''){ entry[field] = null; }
      else{
        const value = Number(text);
        if(!Number.isFinite(value) || value < 0 || value > 100){
          if(input) input.classList.add('bad');
          toast(FIELD_LABEL[field] + ' % ต้องเป็นตัวเลข 0 – 100', true);
          return;
        }
        entry[field] = round2(value);
      }
      if(input){
        input.classList.remove('bad');
        input.value = entry[field] === null ? '' : entry[field];
        if(field !== 'actual') input.classList.toggle('manual', entry[field] !== null);
      }
      if(isEmptyEntry(entry)) delete doc.entries[key];
      markDirty();
      refreshDerived();
      if(entry[field] === null) return;
      const index = weeks.findIndex(week=>week.end === key);
      const earlier = field === 'actual'
        ? derived().slice(0, index).filter(row=>row.actual !== null).map(row=>row.actual).pop()
        : index > 0 ? weeks[index - 1][field] : undefined;
      if(earlier !== undefined && entry[field] < earlier) toast(`หมายเหตุ: ${FIELD_LABEL[field]} สะสมสัปดาห์นี้น้อยกว่าสัปดาห์ก่อนหน้า`, true);
    }
    const setActual = (key, raw, input) => setValue(key, 'actual', raw, input);
    function clearOverrides(){
      if(!hasOverrides() || !confirm('ล้างค่า Plan / Forecast ที่กรอกทับทั้งหมด แล้วกลับไปใช้ค่าจาก Gantt ใช่หรือไม่?')) return;
      Object.keys(doc.entries).forEach(key=>{
        const entry = doc.entries[key];
        delete entry.plan; delete entry.forecast;
        if(isEmptyEntry(entry)) delete doc.entries[key];
      });
      markDirty(); drawAll();
      toast('กลับไปใช้ค่า Plan / Forecast จาก Gantt แล้ว — กด "บันทึก" เพื่อเก็บขึ้นระบบ');
    }
    function pullFromGantt(){
      const week = targetWeek();
      if(!week) return;
      const value = overallPct(model);
      const existing = actualOf(week.end);
      if(existing !== null && existing !== value && !confirm(`W${week.index} มี Actual ${existing}% อยู่แล้ว ต้องการแทนที่ด้วย ${value}% (คำนวณจาก % Done ใน Gantt) หรือไม่?`)) return;
      const input = container.querySelector(`tr[data-week="${week.end}"] input.act`);
      setActual(week.end, String(value), input);
      if(input){ input.scrollIntoView({block:'center'}); input.focus(); }
      toast(`ใส่ Actual W${week.index} = ${value}% (จาก % Done ใน Gantt) — กด "บันทึก" เพื่อเก็บขึ้นระบบ`);
    }
    function printScurve(){
      const rows = derived();
      const canvas = container.querySelector('#scvCanvas');
      let image = '';
      if(canvas && chart){
        // Render once at higher pixel density so the chart stays sharp on paper.
        const ratio = chart.options.devicePixelRatio;
        chart.options.devicePixelRatio = 3; chart.resize();
        image = canvas.toDataURL('image/png');
        chart.options.devicePixelRatio = ratio; chart.resize();
      }
      const kpis = container.querySelector('#scvKpis');
      const kpiHtml = kpis ? [...kpis.querySelectorAll('.scv-kpi')].map(k=>`<div class="k"><b>${k.querySelector('.v').innerHTML}</b><span>${esc(k.querySelector('.l').innerText)}</span></div>`).join('') : '';
      const current = currentWeekIndex();
      const body = weeks.map((week, i)=>{
        const row = rows[i], note = (doc.entries[week.end] && doc.entries[week.end].note) || '';
        const mark = field => V2 && week[field + 'Manual'] ? ' *' : '';
        return `<tr class="${i === current ? 'cur' : ''}"><td>W${week.index}</td><td>${esc(week.from)} → ${esc(week.end)}</td>
          <td class="n">${fmt(week.planWeek)}</td><td class="n pl">${fmt(week.plan)}${mark('plan')}</td><td class="n fc">${fmt(week.forecast)}${mark('forecast')}</td>
          <td class="n ac">${fmt(row.actual)}</td><td class="n">${fmt(row.actualWeek)}</td><td class="n">${row.variance === null ? '' : (row.variance > 0 ? '+' : '') + row.variance.toFixed(2)}</td>
          <td class="nt">${esc(note)}</td></tr>`;
      }).join('');
      const html = `<h1>📈 S-Curve (Overall Progress)${V2 ? ' Ver.2' : ''} — ${esc(model.name || 'Project')}</h1>
        <div class="meta"><span>แผนจาก ${esc(scheduleSource || 'Gantt Chart (MS Project)')}</span><span>${weeks.length} สัปดาห์ (${esc(weeks[0] ? weeks[0].from : '-')} → ${esc(weeks.length ? weeks[weeks.length - 1].end : '-')})</span>
        <span>${basis && basis.byWeight ? 'น้ำหนัก: Weight %' : 'น้ำหนัก: ระยะเวลา'}</span><span>พิมพ์เมื่อ ${esc(today())}${userName() ? ' โดย ' + esc(userName()) : ''}</span>${dirty ? '<span style="color:#B45309">● มีข้อมูลที่ยังไม่ได้บันทึก</span>' : ''}</div>
        <div class="kpis">${kpiHtml}</div>
        ${image ? `<img class="chart" src="${image}">` : ''}
        <table><thead><tr><th>สัปดาห์</th><th>ช่วงวันที่</th><th>Plan รายสัปดาห์ %</th><th>Plan สะสม %</th><th>Forecast สะสม %</th><th>Actual สะสม %</th><th>Actual รายสัปดาห์ %</th><th>Variance %</th><th>หมายเหตุ</th></tr></thead>
        <tbody>${body}</tbody></table>${V2 ? '<div class="meta" style="margin-top:4px">* = ค่าที่กรอกทับ (ไม่ได้มาจาก Gantt)</div>' : ''}`;
      const css = `
        .kpis{display:flex;gap:6px;margin-bottom:6px;} .k{flex:1;border:1px solid #CBD5E1;border-radius:5px;padding:4px 6px;} .k b{display:block;font-size:14px;} .k span{color:#555;font-size:9px;}
        img.chart{width:100%;max-height:105mm;object-fit:contain;border:1px solid #CBD5E1;border-radius:5px;margin-bottom:6px;page-break-after:auto;}
        th{text-align:center;} td.n{text-align:right;font-family:monospace;} td.pl{color:#2563EB;font-weight:700;} td.fc{color:#D97706;} td.ac{color:#0E8F82;font-weight:700;}
        td.nt{white-space:normal;} tr.cur td{background:#FFFBEB;}`;
      gantt.printDocument((model.name || 'project') + ' - S-Curve', html, css, context.paper || 'A3');
    }
    function exportXlsx(){
      const xlsx = context.xlsx;
      if(!xlsx){ toast('ไม่พบไลบรารี XLSX', true); return; }
      const rows = derived();
      const header = ['Week','From','To','Plan Weekly %','Plan Cumulative %','Forecast Cumulative %','Actual Cumulative %','Actual Weekly %','Variance %','Note']
        .concat(V2 ? ['Plan from Gantt %','Plan Manual','Forecast from Gantt %','Forecast Manual'] : []);
      const data = weeks.map((week, i)=>['W' + week.index, week.from, week.end, week.planWeek, week.plan, week.forecast,
        rows[i].actual === null ? '' : rows[i].actual, rows[i].actualWeek === null ? '' : rows[i].actualWeek, rows[i].variance === null ? '' : rows[i].variance,
        (doc.entries[week.end] && doc.entries[week.end].note) || '']
        .concat(V2 ? [week.planAuto, week.planManual ? 'Yes' : '', week.forecastAuto, week.forecastManual ? 'Yes' : ''] : []));
      const sheet = xlsx.utils.aoa_to_sheet([header].concat(data));
      sheet['!cols'] = [7,12,12,13,16,19,18,15,11,40,16,11,19,15].map(wch=>({wch}));
      const book = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(book, sheet, 'S-Curve');
      xlsx.writeFile(book, ((model.name || 'project') + (V2 ? ' - S-Curve V2' : ' - S-Curve')).replace(/[\\/:*?"<>|]+/g, '_') + '.xlsx');
    }

    function drawShell(){
      container.innerHTML = `<div class="scv-root">
        <div class="scv-toolbar">
          <button class="btn btn-ghost" type="button" id="scvSave" style="background:var(--progress);border-color:var(--progress);color:#fff;">💾 บันทึก</button>
          <button class="btn btn-ghost" type="button" id="scvPull">📥 ดึง % จาก Gantt</button>
          <button class="btn btn-ghost" type="button" id="scvExport">⬆ Export Excel</button>
          <button class="btn btn-ghost" type="button" id="scvPrint" title="พิมพ์กราฟ + ตาราง (A3 แนวนอน)">🖨 พิมพ์</button>
          <button class="btn btn-ghost" type="button" id="scvToday">📍 ไปสัปดาห์ปัจจุบัน</button>
          <button class="btn btn-ghost" type="button" id="scvReload" title="โหลดแผนจาก Gantt ใหม่">⟳ รีเฟรช</button>
          ${V2 ? '<button class="btn btn-ghost" type="button" id="scvClearOvr" title="ล้างค่า Plan/Forecast ที่กรอกทับทั้งหมด">↺ ใช้ Plan/Forecast จาก Gantt ทั้งหมด</button>' : ''}
          <label title="เปลี่ยนได้เฉพาะตอนที่ยังไม่มีการกรอก Actual${V2 ? ' / Plan / Forecast' : ''}">วันตัดรอบสัปดาห์ (สิ้นสุด)
            <select id="scvCutoff">${WEEKDAYS.map((name, i)=>`<option value="${i}">${name}</option>`).join('')}</select>
          </label>
        </div>
        <div class="scv-info" id="scvInfo"></div>
        <div class="ls-bar" id="scvLocal" hidden></div>
        <div class="scv-kpis" id="scvKpis"></div>
        <div class="scv-chart">${ChartLib ? '<canvas id="scvCanvas"></canvas>' : '<div class="dash-empty">โหลด Chart.js ไม่สำเร็จ</div>'}</div>
        <div class="scv-table-wrap"><table class="scv-table"><thead><tr>
          <th>สัปดาห์</th><th>ช่วงวันที่</th><th>Plan รายสัปดาห์ %</th><th>Plan สะสม %<br><small>${V2 ? '(Gantt Baseline / กรอกทับ)' : '(Baseline)'}</small></th><th>Forecast สะสม %<br><small>${V2 ? '(Gantt ปัจจุบัน / กรอกทับ)' : '(แผนปัจจุบัน)'}</small></th>
          <th>Actual สะสม %<br><small>(กรอกเอง)</small></th><th>Actual รายสัปดาห์ %</th><th>Variance %</th><th style="width:30%;">หมายเหตุ</th>
        </tr></thead><tbody id="scvBody"></tbody></table></div>
        <div class="scv-help">
          <b>วิธีใช้:</b> กรอก <b>Actual สะสม %</b> (Overall progress ณ วันสิ้นสุดสัปดาห์) ในแต่ละสัปดาห์ แล้วกด <kbd>Enter</kbd> เพื่อไปสัปดาห์ถัดไป · เว้นว่างได้ถ้ายังไม่ได้อัปเดต · กด "💾 บันทึก" เพื่อเก็บขึ้นระบบ
          · <b>Plan</b> คำนวณจากวันที่ Baseline ของ Gantt, <b>Forecast</b> จากวันที่ปัจจุบันใน Gantt — ถ่วงน้ำหนักด้วยคอลัมน์ <b>Weight %</b> ใน Gantt (Task ที่ไม่กรอก = 0%; ถ้ายังไม่กรอกเลยจะใช้ระยะเวลาวันทำงานแทน) และภายในแต่ละ Task กระจายเท่ากันทุกวันทำงาน
          · แก้แผน/Baseline ได้ที่เมนู Gantt Chart (MS Project) แล้วกด ⟳ รีเฟรช
          ${V2 ? '· <b>Ver.2:</b> ช่อง Plan / Forecast ที่ว่างจะใช้ค่าจาก Gantt (ตัวเลขจาง) — พิมพ์ค่าสะสม % เพื่อกรอกทับ (ช่องเป็นสีเหลือง) ลบให้ว่างเพื่อกลับไปใช้ค่าจาก Gantt; Plan รายสัปดาห์คำนวณจากค่าที่ใช้จริง' : ''}
        </div>
      </div>`;
      rootRef = container.querySelector('.scv-root');

      container.querySelector('#scvSave').addEventListener('click', save);
      container.querySelector('#scvPull').addEventListener('click', pullFromGantt);
      container.querySelector('#scvExport').addEventListener('click', exportXlsx);
      container.querySelector('#scvPrint').addEventListener('click', printScurve);
      if(V2) container.querySelector('#scvClearOvr').addEventListener('click', clearOverrides);
      container.querySelector('#scvReload').addEventListener('click', async ()=>{
        if(dirty && !confirm('มีข้อมูลที่ยังไม่ได้บันทึก (ฉบับร่างยังเก็บไว้ในเครื่อง) ต้องการรีเฟรชหรือไม่?')) return;
        await init();
      });
      container.querySelector('#scvToday').addEventListener('click', ()=>{
        const week = weeks[currentWeekIndex()];
        const tr = week && container.querySelector(`tr[data-week="${week.end}"]`);
        if(tr){ tr.scrollIntoView({block:'center'}); tr.querySelector('input.act').focus(); }
      });
      container.querySelector('#scvCutoff').addEventListener('change', event=>{
        if(hasActuals() || hasOverrides()){ event.target.value = String(doc.cutoff); return; }
        doc.cutoff = Number(event.target.value);
        doc.entries = {};
        markDirty(); drawAll();
      });
      const body = container.querySelector('#scvBody');
      body.addEventListener('change', event=>{
        const input = event.target.closest('input[data-field]');
        const tr = event.target.closest('tr[data-week]');
        if(!input || !tr) return;
        const key = tr.dataset.week;
        if(input.dataset.field !== 'note'){ setValue(key, input.dataset.field, input.value, input); return; }
        const entry = doc.entries[key] || (doc.entries[key] = {actual:null, note:''});
        entry.note = input.value;
        if(isEmptyEntry(entry)) delete doc.entries[key];
        markDirty(); drawInfo();
      });
      const selectRow = event=>{
        const tr = event.target.closest('tr[data-week]');
        if(!tr || tr.dataset.week === selectedWeek) return;
        selectedWeek = tr.dataset.week;
        markSelected();
      };
      body.addEventListener('click', selectRow);
      body.addEventListener('focusin', selectRow);
      body.addEventListener('keydown', event=>{
        if(event.key !== 'Enter' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        const input = event.target.closest('input[data-field]');
        const tr = event.target.closest('tr[data-week]');
        if(!input || !tr) return;
        event.preventDefault();
        const next = event.key === 'ArrowUp' ? tr.previousElementSibling : tr.nextElementSibling;
        const target = next && next.querySelector(`input[data-field="${input.dataset.field}"]`);
        if(target){ target.focus(); target.select(); } else input.blur();
      });
    }

    async function init(){
      if(chart){ chart.destroy(); chart = null; }
      rootRef = null;
      container.innerHTML = '<div class="dash-empty">กำลังโหลด S-Curve...</div>';
      const loading = container.firstElementChild;
      model = null;
      await Promise.all([loadSchedule(), loadDoc()]);
      if(!container.contains(loading)) return; // another page replaced the container while loading
      if(!model){
        container.innerHTML = '<div class="dash-empty" style="padding:40px;">ยังไม่มีแผนงาน — ไปที่เมนู "Gantt Chart (MS Project)" นำเข้าไฟล์ MS Project XML แล้วกด "บันทึก" ก่อน จากนั้นกลับมาที่หน้านี้</div>';
        return;
      }
      try{
        if(doc.cutoff === null) doc.cutoff = defaultCutoff(model);
        drawShell();
        drawAll();
        const week = weeks[currentWeekIndex()];
        const tr = week && container.querySelector(`tr[data-week="${week.end}"]`);
        if(tr) tr.scrollIntoView({block:'nearest'});
      }catch(error){
        container.innerHTML = '<div class="dash-empty">คำนวณ S-Curve ไม่สำเร็จ: ' + esc(error.message) + '</div>';
      }
    }

    const beforeUnload = event=>{
      if(isGone()){ window.removeEventListener('beforeunload', beforeUnload); if(chart){ chart.destroy(); chart = null; } return; }
      if(dirty){ event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return init();
  }

  root.ProjectSCurve = {render, computeWeeks, overallPct, defaultCutoff, weightBasis};
  if(typeof module !== 'undefined' && module.exports) module.exports = root.ProjectSCurve;
})(typeof globalThis !== 'undefined' ? globalThis : this);
