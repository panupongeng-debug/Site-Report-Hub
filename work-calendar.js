(function(root){
  'use strict';

  const DAY_MS = 86400000;
  const TABLE = 'project_work_calendar';
  const ROW_ID = 'default';
  const WEEKDAY_TH = ['อา','จ','อ','พ','พฤ','ศ','ส'];
  const WEEK_PRESETS = [
    {label:'7 วัน (ทุกวัน)', week:[true,true,true,true,true,true,true]},
    {label:'6 วัน (หยุดอาทิตย์)', week:[false,true,true,true,true,true,true]},
    {label:'5 วัน (จ–ศ)', week:[false,true,true,true,true,true,false]}
  ];
  const isIso = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
  const toDay = iso => Math.floor(Date.UTC(Number(iso.slice(0,4)), Number(iso.slice(5,7)) - 1, Number(iso.slice(8,10))) / DAY_MS);
  const toIso = day => new Date(day * DAY_MS).toISOString().slice(0,10);
  const weekdayOf = day => ((day + 4) % 7 + 7) % 7;

  function defaultCalendar(){
    return {name:'Standard', workWeek:[true,true,true,true,true,true,true], holidays:[]};
  }

  function normalizeCalendar(raw){
    const value = raw || {};
    const week = Array.isArray(value.workWeek) ? value.workWeek : Array.isArray(value.work_week) ? value.work_week : null;
    const workWeek = week && week.length === 7 && week.some(Boolean) ? week.map(Boolean) : defaultCalendar().workWeek;
    const holidays = (Array.isArray(value.holidays) ? value.holidays : [])
      .filter(h=>h && isIso(h.from) && isIso(h.to) && h.from <= h.to)
      .map(h=>({from:h.from, to:h.to, name:String(h.name || '').trim()}))
      .sort((a,b)=>a.from.localeCompare(b.from));
    return {name:String(value.name || '').trim() || 'Standard', workWeek, holidays};
  }

  const compiled = new WeakMap();
  function compile(calendar){
    const cal = calendar || defaultCalendar();
    let entry = compiled.get(cal);
    if(entry) return entry;
    const normal = normalizeCalendar(cal);
    const holidayNames = new Map();
    normal.holidays.forEach(h=>{
      for(let day = toDay(h.from), end = Math.min(toDay(h.to), toDay(h.from) + 3660); day <= end; day++) if(!holidayNames.has(day)) holidayNames.set(day, h.name || 'วันหยุด');
    });
    entry = {workWeek:normal.workWeek, holidayNames, isWork:day=>normal.workWeek[weekdayOf(day)] && !holidayNames.has(day)};
    compiled.set(cal, entry);
    return entry;
  }

  function isWorkDay(calendar, iso){
    return isIso(iso) ? compile(calendar).isWork(toDay(iso)) : true;
  }

  function dayInfo(calendar, iso){
    const c = compile(calendar), day = toDay(iso);
    const holidayName = c.holidayNames.get(day) || '';
    const work = c.isWork(day);
    return {work, holidayName, label:work ? '' : (holidayName || 'วันหยุดประจำสัปดาห์ (' + WEEKDAY_TH[weekdayOf(day)] + ')')};
  }

  function countWorkDays(calendar, start, end){
    if(!isIso(start) || !isIso(end) || end < start) return 0;
    const c = compile(calendar);
    let count = 0;
    for(let day = toDay(start), last = toDay(end); day <= last; day++) if(c.isWork(day)) count++;
    return count;
  }

  // Finish date so that [start, finish] contains `workDays` working days (non-working days are skipped).
  function addWorkDays(calendar, start, workDays){
    if(!isIso(start)) return '';
    const target = Math.max(1, Math.round(Number(workDays) || 1));
    const c = compile(calendar);
    let day = toDay(start), count = 0;
    for(let guard = 0; guard < 40000; guard++, day++){
      if(c.isWork(day) && ++count >= target) return toIso(day);
    }
    return toIso(day);
  }

  function describe(calendar){
    const cal = normalizeCalendar(calendar);
    return `${cal.name} · ทำงาน ${cal.workWeek.filter(Boolean).length} วัน/สัปดาห์${cal.holidays.length ? ' · วันหยุดพิเศษ ' + cal.holidays.length + ' รายการ' : ''}`;
  }

  let cache = null;
  async function load(options, force){
    if(cache && !force) return cache;
    const {baseUrl, headers} = options;
    try{
      const response = await fetch(`${baseUrl}/rest/v1/${TABLE}?select=*&id=eq.${ROW_ID}`, {headers});
      if(!response.ok) throw new Error((await response.text()) || ('HTTP ' + response.status));
      const rows = await response.json();
      cache = {calendar:normalizeCalendar(rows[0]), available:true, error:''};
    }catch(error){
      cache = {calendar:defaultCalendar(), available:false, error:error.message};
    }
    return cache;
  }

  async function save(options, calendar){
    const {baseUrl, headers} = options;
    const cal = normalizeCalendar(calendar);
    const response = await fetch(`${baseUrl}/rest/v1/${TABLE}?on_conflict=id`, {
      method:'POST',
      headers:{...headers, 'Content-Type':'application/json', Prefer:'resolution=merge-duplicates,return=minimal'},
      body:JSON.stringify({id:ROW_ID, name:cal.name, work_week:cal.workWeek, holidays:cal.holidays, updated_at:new Date().toISOString()})
    });
    if(!response.ok) throw new Error((await response.text()) || ('HTTP ' + response.status));
    cache = {calendar:cal, available:true, error:''};
    return cal;
  }

  const CSS = `
    .wc-bg{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:14px;background:rgba(15,23,42,.5)}
    .wc-modal{width:min(640px,100%);max-height:calc(100vh - 28px);overflow:auto;box-sizing:border-box;padding:16px 18px;border-radius:12px;background:#fff;color:var(--ink,#1E2A3E);font:13px var(--body,sans-serif);box-shadow:0 20px 60px rgba(15,23,42,.3)}
    .wc-modal h3{margin:0 0 4px;font-size:16px}.wc-modal .wc-sub{color:var(--muted,#6B7684);font-size:11.5px;margin-bottom:10px}
    .wc-sec{margin:12px 0 6px;font-weight:700;font-size:12px;color:var(--charcoal,#122045)}
    .wc-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:6px 0}
    .wc-modal input[type=text],.wc-modal input[type=date]{padding:5px 7px;border:1px solid var(--line,#E1E5EC);border-radius:6px;font:12px var(--body,sans-serif);box-sizing:border-box}
    .wc-day{display:inline-flex;align-items:center;gap:4px;padding:5px 9px;border:1px solid var(--line,#E1E5EC);border-radius:7px;cursor:pointer;font-weight:600;font-size:12px;user-select:none}
    .wc-day.on{background:#EFF6FF;border-color:#93C5FD;color:#1E40AF}
    .wc-btn{padding:6px 10px;border:1.3px solid var(--line,#E1E5EC);border-radius:7px;background:#fff;color:var(--charcoal,#122045);font:600 12px var(--body,sans-serif);cursor:pointer}
    .wc-btn.primary{background:var(--progress,#2563EB);border-color:var(--progress,#2563EB);color:#fff}
    .wc-btn:disabled{opacity:.55;cursor:not-allowed}
    .wc-hol{max-height:240px;overflow:auto;border:1px solid #EEF1F4;border-radius:8px}
    .wc-hol table{width:100%;border-collapse:collapse;font-size:12px}.wc-hol th,.wc-hol td{padding:4px 6px;border-bottom:1px solid #F1F5F9;text-align:left}
    .wc-hol th{position:sticky;top:0;background:#F8FAFC;font-size:11px;color:var(--muted,#6B7684)}
    .wc-hol td input[type=text]{width:100%}.wc-hol tr.bad td{background:#FEF2F2}
    .wc-note{margin-top:10px;padding:8px 10px;border-radius:8px;background:#EFF6FF;color:#1E40AF;font-size:11.5px;line-height:1.5}
    .wc-warn{margin-top:8px;padding:8px 10px;border-radius:8px;background:#FEF2F2;color:#B91C1C;font-size:11.5px}
  `;
  function installCss(){
    if(document.getElementById('workCalendarStyles')) return;
    const style = document.createElement('style');
    style.id = 'workCalendarStyles';
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));

  // options: {baseUrl, headers, showToast, viewOnly, onSaved(calendar)}
  async function openDialog(options){
    installCss();
    const {showToast = ()=>{}, viewOnly, onSaved} = options;
    const state = await load(options);
    const current = state.calendar;
    const draft = {name:current.name, workWeek:current.workWeek.slice(), holidays:current.holidays.map(h=>({...h}))};
    document.querySelectorAll('.wc-bg').forEach(el=>el.remove());
    const bg = document.createElement('div');
    bg.className = 'wc-bg';
    document.body.appendChild(bg);
    const close = ()=>bg.remove();
    const valid = h => isIso(h.from) && isIso(h.to) && h.from <= h.to;
    const dis = viewOnly ? ' disabled' : '';
    const render = ()=>{
      bg.innerHTML = `<div class="wc-modal" role="dialog" aria-modal="true" aria-label="ปฏิทินการทำงาน">
        <h3>📅 ปฏิทินการทำงาน</h3>
        <div class="wc-sub">ใช้ร่วมกันระหว่าง Project Schedule (Gantt) และ Resource Planning</div>
        <label class="wc-row">ชื่อปฏิทิน <input type="text" data-name value="${esc(draft.name)}" style="flex:1"${dis}></label>
        <div class="wc-sec">วันทำงานในสัปดาห์</div>
        <div class="wc-row">${[1,2,3,4,5,6,0].map(d=>`<label class="wc-day ${draft.workWeek[d] ? 'on' : ''}"><input type="checkbox" data-day="${d}" ${draft.workWeek[d] ? 'checked' : ''}${dis}> ${WEEKDAY_TH[d]}</label>`).join('')}</div>
        <div class="wc-row">${WEEK_PRESETS.map((p,i)=>`<button type="button" class="wc-btn" data-preset="${i}"${dis}>${p.label}</button>`).join('')}</div>
        <div class="wc-sec">วันหยุดพิเศษ (${draft.holidays.length})</div>
        <div class="wc-hol"><table><thead><tr><th>ตั้งแต่</th><th>ถึง</th><th>ชื่อวันหยุด</th><th></th></tr></thead><tbody>
          ${draft.holidays.length ? draft.holidays.map((h,i)=>`<tr data-h="${i}" class="${valid(h) ? '' : 'bad'}">
            <td><input type="date" data-hf="from" value="${esc(h.from)}"${dis}></td><td><input type="date" data-hf="to" value="${esc(h.to)}"${dis}></td>
            <td><input type="text" data-hf="name" value="${esc(h.name)}" placeholder="เช่น วันสงกรานต์"${dis}></td>
            <td>${viewOnly ? '' : `<button type="button" class="wc-btn" data-hdel="${i}" title="ลบ" aria-label="ลบวันหยุด">🗑</button>`}</td></tr>`).join('')
            : '<tr><td colspan="4" style="color:var(--muted,#6B7684);text-align:center;padding:10px;">ยังไม่มีวันหยุดพิเศษ</td></tr>'}
        </tbody></table></div>
        ${viewOnly ? '' : `<div class="wc-row"><button type="button" class="wc-btn" data-hadd>＋ เพิ่มวันหยุด</button><button type="button" class="wc-btn" data-hsort>↕ เรียงตามวันที่</button><span style="color:var(--muted,#6B7684);font-size:11px;">วันหยุดวันเดียวให้ใส่ "ตั้งแต่" กับ "ถึง" วันเดียวกัน</span></div>`}
        <div class="wc-note"><b>Project Schedule:</b> Duration นับเฉพาะวันทำงาน (ใส่ Duration แล้ว Finish จะข้ามวันหยุด) และแรเงาวันหยุดใน Gantt<br><b>Resource Planning:</b> แยกนับ Man Power ระหว่างวันทำงานกับวันหยุด และแรเงาวันหยุดใน Timesheet</div>
        ${state.available ? '' : `<div class="wc-warn">ยังไม่พบตาราง <b>${TABLE}</b> — กรุณารันไฟล์ <b>supabase/project_work_calendar.sql</b> ใน Supabase SQL Editor ก่อนบันทึก (ตอนนี้ใช้ปฏิทิน 7 วันเป็นค่าเริ่มต้น)</div>`}
        <div class="wc-row" style="justify-content:flex-end;margin-top:12px"><button type="button" class="wc-btn" data-cancel>${viewOnly ? 'ปิด' : 'ยกเลิก'}</button>${viewOnly ? '' : '<button type="button" class="wc-btn primary" data-apply>บันทึกปฏิทิน</button>'}</div>
      </div>`;
    };
    render();
    bg.addEventListener('pointerdown', event=>{ if(event.target === bg) close(); });
    bg.addEventListener('keydown', event=>{ if(event.key === 'Escape') close(); });
    bg.addEventListener('input', event=>{
      const el = event.target;
      if(el.hasAttribute('data-name')){ draft.name = el.value; return; }
      const tr = el.closest('tr[data-h]');
      if(tr && el.dataset.hf){
        const h = draft.holidays[Number(tr.dataset.h)];
        h[el.dataset.hf] = el.value;
        if(el.dataset.hf === 'from' && isIso(el.value) && (!isIso(h.to) || h.to < el.value)){ h.to = el.value; tr.querySelector('[data-hf="to"]').value = el.value; }
        tr.classList.toggle('bad', !valid(h));
      }
    });
    bg.addEventListener('change', event=>{
      const el = event.target;
      if(el.dataset.day !== undefined){ draft.workWeek[Number(el.dataset.day)] = el.checked; render(); }
    });
    bg.addEventListener('click', async event=>{
      const el = event.target.closest('button');
      if(!el) return;
      if(el.dataset.preset !== undefined){ draft.workWeek = WEEK_PRESETS[Number(el.dataset.preset)].week.slice(); render(); }
      else if(el.hasAttribute('data-hadd')){
        draft.holidays.push({from:'', to:'', name:''});
        render();
        const inputs = bg.querySelectorAll('[data-hf="from"]');
        if(inputs.length) inputs[inputs.length - 1].focus();
      }
      else if(el.dataset.hdel !== undefined){ draft.holidays.splice(Number(el.dataset.hdel), 1); render(); }
      else if(el.hasAttribute('data-hsort')){ draft.holidays.sort((a,b)=>(a.from || '9').localeCompare(b.from || '9')); render(); }
      else if(el.hasAttribute('data-cancel')) close();
      else if(el.hasAttribute('data-apply')){
        if(!draft.workWeek.some(Boolean)){ showToast('ต้องมีวันทำงานอย่างน้อย 1 วัน', true); return; }
        const bad = draft.holidays.filter(h=>(h.from || h.to) && !valid(h));
        if(bad.length){ showToast('วันหยุด ' + bad.length + ' รายการวันที่ไม่ถูกต้อง (ถึง ต้องไม่ก่อน ตั้งแต่) — แก้หรือลบก่อน', true); return; }
        el.disabled = true;
        try{
          const saved = await save(options, {name:draft.name, workWeek:draft.workWeek, holidays:draft.holidays.filter(h=>h.from && h.to)});
          close();
          showToast('บันทึกปฏิทินแล้ว — ' + describe(saved));
          if(onSaved) await onSaved(saved);
        }catch(error){
          el.disabled = false;
          showToast('บันทึกปฏิทินไม่สำเร็จ: ' + error.message + ' (รัน supabase/project_work_calendar.sql แล้วหรือยัง?)', true);
        }
      }
    });
  }

  const api = {defaultCalendar, normalizeCalendar, isWorkDay, dayInfo, countWorkDays, addWorkDays, describe, load, save, openDialog};
  root.WorkCalendar = api;
  if(typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
