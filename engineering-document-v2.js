(function(root){
  'use strict';

  const text = value => value == null ? '' : String(value).trim();
  const norm = value => text(value).toUpperCase();
  const isPmDoc = doc => /-PM-/i.test(doc);
  const blank = value => value == null || value === '';
  const notIssued = row => blank(row.actualIssue) && norm(row.conStatus) !== 'COMPLETED';
  const pct = value => (value * 100).toFixed(2) + '%';
  const average = (rows, key) => {
    const values = rows.map(row=>row[key]).filter(value=>typeof value === 'number' && Number.isFinite(value));
    return values.length ? values.reduce((sum,value)=>sum+value,0) / values.length : 0;
  };
  const dateValue = value => {
    if(blank(value)) return '';
    if(value instanceof Date && !isNaN(value)) return value.toISOString().slice(0,10);
    if(typeof value === 'number'){
      const date = new Date(Date.UTC(1899,11,30) + Math.floor(value) * 86400000);
      if(!isNaN(date)) return date.toISOString().slice(0,10);
    }
    const date = text(value).slice(0,10);
    if(/^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0,10) === date) return date;
    throw new Error('พบวันที่ไม่ถูกต้องในไฟล์: ' + text(value));
  };
  const numberValue = value => typeof value === 'number' && Number.isFinite(value) ? value : null;

  function parseWorkbook(workbook, xlsx){
    const required = {
      'Progress all': ['Project No','Project Name','Doc No','Doc Name','Dis.','Rev','Plan Issue to Backspace','Actual Issue to Backspace','Plan Issue','Plan Complete','For Review Status','AC','Rev','Plan Issue','Plan Complete','For Con Status','AC','Plan Progress','Actual Progress','Doc Creator'],
      'Deliver_Rev': ['Doc No','Purpose & Doc Name & Rev','Document Status','Pending Person','Actual Issue to Backspace','PM Approved Date','Status','External Approved Date','Status','Remaintime'],
      'Pending': ['Name','Project Name','Doc No','Doc Name','Doc Status','Issued to BackSpace','Internal Due Date','Internal Approved','External Due Date','External Approved']
    };
    const sheets = {};
    for(const [name, headers] of Object.entries(required)){
      if(!workbook.Sheets[name]) throw new Error('ไม่พบชีต ' + name);
      const rows = xlsx.utils.sheet_to_json(workbook.Sheets[name], {header:1, raw:true, defval:null});
      if(!rows.length || headers.some((header,index)=>norm(rows[0][index]) !== norm(header))){
        throw new Error('หัวคอลัมน์ของชีต ' + name + ' ไม่ตรงกับรูปแบบ Summary Eng');
      }
      sheets[name] = rows.slice(1);
    }
    const progress = sheets['Progress all'].filter(row=>text(row[2])).map(row=>({
      doc:text(row[2]), name:text(row[3]), discipline:text(row[4]), planIssue:dateValue(row[6]),
      actualIssue:dateValue(row[7]), reviewRevision:text(row[5]), reviewStatus:text(row[10]),
      conRevision:text(row[12]), conStatus:text(row[15]),
      plan:numberValue(row[17]), actual:numberValue(row[18]), creator:text(row[19])
    }));
    if(!progress.length) throw new Error('ไม่พบเอกสารในชีต Progress all');
    let doc = '';
    const revisions = [];
    for(const row of sheets.Deliver_Rev){
      const purpose = text(row[1]);
      if(!purpose){ doc=''; continue; }
      if(text(row[0])) doc=text(row[0]);
      if(norm(purpose) === 'TOTAL') continue;
      if(!doc) throw new Error('ชีต Deliver_Rev มีรายการ Revision ที่ไม่มี Doc No');
      const match = purpose.match(/,\s*Rev\.?\s*([^,\s]+)\s*$/i);
      revisions.push({
        doc, name:match ? purpose.slice(0,match.index).trim() : purpose,
        revision:match ? match[1] : '', status:text(row[2]), pendingPerson:text(row[3]),
        issue:dateValue(row[4]), pmDate:dateValue(row[5]), pmCode:text(row[6]),
        externalDate:dateValue(row[7]), externalCode:text(row[8])
      });
    }
    let person = '';
    const pending = [];
    for(const row of sheets.Pending){
      if(!text(row[2])) continue;
      if(text(row[0])) person=text(row[0]);
      if(!person) throw new Error('ชีต Pending มีรายการที่ไม่มีผู้รับผิดชอบ');
      pending.push({person, doc:text(row[2]), name:text(row[3]), status:text(row[4]),
        issue:dateValue(row[5]), due:dateValue(row[6]), approved:dateValue(row[7]),
        externalDue:dateValue(row[8]), externalApproved:dateValue(row[9])});
    }
    return {progress,revisions,pending};
  }

  function calculate(payload, isPm, referenceDate){
    const progress = payload.progress.filter(row=>(norm(row.discipline)==='PM')===isPm);
    const revisions = payload.revisions.filter(row=>isPmDoc(row.doc)===isPm);
    const pending = payload.pending.filter(row=>isPmDoc(row.doc)===isPm);
    const latestByDoc = new Map();
    revisions.forEach(row=>latestByDoc.set(norm(row.doc),row));
    const latest = Array.from(latestByDoc.values());
    const approved = latest.filter(row=>['A1','A2'].includes(norm(row.pmCode)));
    const revisionsByDoc = new Map();
    payload.revisions.forEach(row=>{
      const doc = norm(row.doc);
      if(!revisionsByDoc.has(doc)) revisionsByDoc.set(doc,[]);
      revisionsByDoc.get(doc).push(row);
    });
    const laterApproval = (row, revision)=>{
      const match = text(revision).match(/^([^.]+)\.(.+)$/);
      if(!match) return null;
      const history = (revisionsByDoc.get(norm(row.doc)) || []).filter(item=>
        norm(text(item.name).split(',')[0])===norm(match[1]) && text(item.revision));
      const rejectedIndex = history.map(item=>norm(item.revision)).lastIndexOf(norm(match[2]));
      const last = history[history.length-1];
      return rejectedIndex >= 0 && rejectedIndex < history.length-1 &&
        norm(last.revision)!==norm(match[2]) && ['A1','A2'].includes(norm(last.pmCode)) ? last : null;
    };
    const resolvedReview = new Map(), resolvedCon = new Map();
    progress.forEach(row=>{
      if(norm(row.reviewStatus)==='REJECTED'){
        const approval = laterApproval(row,row.reviewRevision);
        if(approval) resolvedReview.set(row,approval);
      }
      if(norm(row.conStatus)==='REJECTED'){
        const approval = laterApproval(row,row.conRevision);
        if(approval) resolvedCon.set(row,approval);
      }
    });
    const unissued = progress.filter(notIssued);
    const overdueIssue = unissued.filter(row=>row.planIssue && row.planIssue < referenceDate);
    const overduePending = pending.filter(row=>row.due && row.due < referenceDate && blank(row.approved));
    return {progress,revisions,pending,latest,approved,resolvedReview,resolvedCon,unissued,overdueIssue,overduePending};
  }

  function render(container, context){
    let payload = null, fileName = '', importedAt = '', selected = null, selectedName = '', busy = false;
    let isPm = false, referenceDate = context.todayISO();
    const defaultStart = new Date(referenceDate + 'T00:00:00Z');
    defaultStart.setUTCDate(defaultStart.getUTCDate() - 7);
    let approvalStart = defaultStart.toISOString().slice(0,10), approvalEnd = referenceDate;
    const esc = context.escapeHtml;
    const cell = value => esc(value == null || value === '' ? '-' : String(value));
    const group = (rows, key) => Array.from(new Set(rows.map(row=>text(row[key])).filter(Boolean)));
    const table = (headers, rows, options={}) => `<div class="db-table-wrap"><table class="db-table"><thead><tr>${headers.map(v=>`<th>${esc(v)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map((row,i)=>`<tr${options.rowClass && options.rowClass(row,i) ? ' class="ed2-overdue"' : ''}>${row.map((v,j)=>`<td${options.cellClass && options.cellClass(row,i,j) ? ' class="ed2-alert"' : ''}>${cell(v)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${headers.length}" style="text-align:center;">ไม่พบข้อมูล</td></tr>`}</tbody></table></div>`;
    const section = (title, body) => `<div class="dash-section"><h3>${esc(title)}</h3>${body}</div>`;
    const kpis = items => `<div class="dash-kpi-row" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr));">${items.map(([label,value,alert])=>`<div class="dash-kpi${alert ? ' ed2-alert' : ''}"><div class="v">${cell(value)}</div><div class="l">${esc(label)}</div></div>`).join('')}</div>`;
    const hasProgress = (rows, key) => rows.some(row=>typeof row[key] === 'number' && Number.isFinite(row[key]));
    const behindPlan = rows => hasProgress(rows,'plan') && hasProgress(rows,'actual') && average(rows,'actual') < average(rows,'plan');
    const chartWidth = value => Math.max(0, Math.min(100, value * 100));
    const swatch = (color, label)=>`<span><i class="ed2-swatch" style="background:${color};"></i>${esc(label)}</span>`;
    function visuals(m){
      const progressGroups = isPm ? [{name:'PM รวม', rows:m.progress}] :
        Array.from(new Set(m.progress.map(row=>text(row.discipline) || 'ไม่ระบุแผนก')))
          .map(name=>({name,rows:m.progress.filter(row=>(text(row.discipline) || 'ไม่ระบุแผนก') === name)}));
      const progress = progressGroups.map(({name,rows})=>{
        const plan = hasProgress(rows,'plan') ? average(rows,'plan') : null;
        const actual = hasProgress(rows,'actual') ? average(rows,'actual') : null;
        const behind = behindPlan(rows);
        const bar = (value, color)=>`<div class="ed2-bar" aria-hidden="true"><span style="width:${value === null ? 0 : chartWidth(value)}%;background:${color};"></span></div>`;
        return `<div class="ed2-chart-item"><div class="ed2-chart-label"><b>${esc(name)}</b><span>Plan ${plan === null ? '–' : pct(plan)} · <span class="${behind ? 'ed2-alert' : ''}">Actual ${actual === null ? '–' : pct(actual)}${behind ? ' · ต่ำกว่าแผน' : ''}</span></span></div>
          ${bar(plan,'#64748B')}${bar(actual,behind ? '#DC2626' : '#2563EB')}</div>`;
      }).join('');
      const people = Array.from(new Set(m.pending.map(row=>text(row.person) || 'ไม่ระบุผู้รับผิดชอบ'))).map(name=>{
        const rows = m.pending.filter(row=>(text(row.person) || 'ไม่ระบุผู้รับผิดชอบ') === name);
        return {name, total:rows.length, overdue:rows.filter(row=>m.overduePending.includes(row)).length};
      }).sort((a,b)=>b.overdue-a.overdue || b.total-a.total);
      const max = Math.max(1,...people.map(person=>person.total));
      const pending = people.map(person=>`<div class="ed2-chart-item"><div class="ed2-chart-label"><b>${esc(person.name)}</b><span>${person.total} รายการ · <span class="${person.overdue ? 'ed2-alert' : ''}">เกินกำหนด ${person.overdue}</span></span></div>
        <div class="ed2-bar" aria-hidden="true"><span style="width:${person.overdue/max*100}%;background:#DC2626;"></span><span style="width:${(person.total-person.overdue)/max*100}%;background:#94A3B8;"></span></div></div>`).join('');
      return `<div class="ed2-visuals">
        <div class="ed2-chart"><h4>${isPm ? 'Progress เอกสาร PM' : 'Progress ตามแผนก'}</h4>
          <div class="ed2-chart-note">ค่าเฉลี่ยเอกสารที่มีข้อมูลของแต่ละค่า · Actual ต่ำกว่า Plan แสดงสีแดง</div>
          <div class="ed2-legend">${swatch('#64748B','Plan')}${swatch('#2563EB','Actual')}${swatch('#DC2626','Actual ต่ำกว่า Plan')}</div>
          <div class="ed2-chart-list">${progress || '<div class="dash-empty">ไม่พบข้อมูล Progress</div>'}</div></div>
        <div class="ed2-chart"><h4>Pending ตามผู้รับผิดชอบ</h4>
          <div class="ed2-chart-note">เกินกำหนดเมื่อ Internal Due Date ก่อนวันที่อ้างอิงและยังไม่ Internal Approved · Pending อื่น ๆ รวมรายการที่ไม่มีวันกำหนด</div>
          <div class="ed2-legend">${swatch('#DC2626','เกินกำหนด')}${swatch('#94A3B8','Pending อื่น ๆ')}</div>
          <div class="ed2-chart-list">${pending || '<div class="dash-empty">ไม่พบรายการ Pending</div>'}</div></div>
      </div>`;
    }
    const endpoint = context.url + '/rest/v1/engineering_document_v2_snapshot';

    async function load(){
      try{
        const response = await fetch(endpoint + '?id=eq.1&select=*', {headers:context.headers});
        if(!response.ok) throw new Error('HTTP ' + response.status);
        const rows = await response.json();
        if(!Array.isArray(rows)) throw new Error('รูปแบบข้อมูลจาก API ไม่ถูกต้อง');
        if(rows.length){
          const record = rows[0];
          if(!record.payload || !['progress','revisions','pending'].every(key=>Array.isArray(record.payload[key]))) throw new Error('ข้อมูลที่บันทึกมีรูปแบบไม่ถูกต้อง');
          payload=record.payload; fileName=record.file_name; importedAt=record.imported_at;
        }
        draw();
      }catch(error){
        container.innerHTML = `<div class="dash-empty">โหลด Engineering Document Status Ver.2 ไม่สำเร็จ: ${esc(error.message)}<br>กรุณาให้เจ้าของเซิร์ฟเวอร์สร้างตารางและเปิด REST API สำหรับ engineering_document_v2_snapshot</div>`;
      }
    }
    async function choose(file){
      try{
        if(!context.xlsx) throw new Error('โหลด Excel library ไม่สำเร็จ');
        const book = context.xlsx.read(await file.arrayBuffer(), {type:'array'});
        selected = parseWorkbook(book,context.xlsx); selectedName=file.name;
        context.showToast(`อ่านไฟล์สำเร็จ: ${selected.progress.length} เอกสาร, ${selected.revisions.length} revisions, ${selected.pending.length} pending`);
      }catch(error){ selected=null; selectedName=''; context.showToast('อ่านไฟล์ไม่สำเร็จ: ' + error.message,true); }
      draw();
    }
    async function save(){
      if(!selected || busy) return;
      if(!confirm('ยืนยันแทนที่ข้อมูล Ver.2 ทั้งหมดด้วยไฟล์ ' + selectedName + ' หรือไม่?')) return;
      busy=true; draw();
      try{
        const record = {id:1,file_name:selectedName,imported_at:new Date().toISOString(),payload:selected};
        const response = await fetch(endpoint + '?on_conflict=id', {method:'POST',headers:{...context.headers,'Prefer':'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(record)});
        if(!response.ok) throw new Error('HTTP ' + response.status + ' ' + (await response.text()));
        payload=selected; fileName=selectedName; importedAt=record.imported_at; selected=null; selectedName='';
        context.showToast('บันทึกข้อมูล Engineering Document Status Ver.2 แล้ว');
      }catch(error){ context.showToast('บันทึกไม่สำเร็จ: ' + error.message,true); }
      finally{ busy=false; draw(); }
    }
    function draw(){
      let html = `<div class="ed2-dashboard"><div class="dash-section">
        <h2>📐 Engineering Document Status Ver.2</h2>
        <div class="db-toolbar">
          <button type="button" class="btn ${!isPm?'btn-primary':'btn-ghost'}" id="ed2Main">Discipline Dashboard</button>
          <button type="button" class="btn ${isPm?'btn-primary':'btn-ghost'}" id="ed2Pm">Dashboard PM</button>
          <label>วันที่อ้างอิง <input id="ed2Date" type="date" value="${esc(referenceDate)}"></label>
          <label class="btn btn-ghost ed2-import">Select data file for upload<input id="ed2File" type="file" accept=".xlsx,.xls" ${busy?'disabled':''} hidden></label>
          <button type="button" class="btn btn-primary ed2-import" id="ed2Save" ${!selected || busy?'disabled':''}>${busy?'กำลังบันทึก...':'ยืนยันนำเข้า'}</button>
        </div>
        <div class="dash-note">${payload ? `ข้อมูลล่าสุด: ${cell(fileName)} · นำเข้า ${cell(importedAt)} · วันที่อ้างอิงใช้คำนวณเฉพาะหน้าจอ` : 'ยังไม่มีข้อมูล กรุณานำเข้าไฟล์ Summary Eng'}${selected ? ` · เตรียมนำเข้า ${cell(selectedName)} (${selected.progress.length} เอกสาร)` : ''}</div>
      </div>`;
      if(payload){
        const m=calculate(payload,isPm,referenceDate);
        const p=m.progress, latest=m.latest, pending=m.pending, unissued=m.unissued;
        const effectiveStatus = (row,key)=>{
          const approval = (key==='reviewStatus' ? m.resolvedReview : m.resolvedCon).get(row);
          return approval ? 'อนุมัติแล้วหลัง Rejected' : row[key];
        };
        const countStatus = (key,status)=>p.filter(row=>norm(effectiveStatus(row,key))===norm(status)).length;
        const rejectedReview = p.filter(row=>norm(effectiveStatus(row,'reviewStatus'))==='REJECTED');
        const rejectedCon = p.filter(row=>norm(effectiveStatus(row,'conStatus'))==='REJECTED');
        const missingRevisions = rejectedReview.some(row=>!text(row.reviewRevision)) || rejectedCon.some(row=>!text(row.conRevision));
        const pctOf = (n,total)=>pct(total ? n/total : 0);
        const latestCount = latest.length, approvedCount=m.approved.length;
        html += section('ภาพรวมแบบกราฟ',visuals(m));
        html += section(isPm?'1. ภาพรวมเอกสาร Discipline PM':'1. ภาพรวม Progress / Pending',kpis(isPm ? [
          ['เอกสาร PM',p.length],['Plan Progress เฉลี่ย',pct(average(p,'plan'))],['Actual Progress เฉลี่ย',pct(average(p,'actual')),behindPlan(p)],
          ['Rev ล่าสุด',latestCount],['Rev ก่อนหน้า',m.revisions.length-latestCount],['Pending',pending.length]
        ] : [
          ['เอกสารทั้งหมด',p.length],['Plan Progress เฉลี่ย',pct(average(p,'plan'))],['Actual Progress เฉลี่ย',pct(average(p,'actual')),behindPlan(p)],
          ['Pending ทั้งหมด',pending.length],['Pending เกินกำหนด',m.overduePending.length,m.overduePending.length > 0],['ผู้รับผิดชอบ Pending',group(pending,'person').length]
        ]));
        html += section('2. Rev / Review / Issue',kpis([
          ['Rev ล่าสุด',latestCount],['Rev ก่อนหน้า',m.revisions.length-latestCount],['For Review: Completed',countStatus('reviewStatus','Completed')],
          ['For Review: Rejected',rejectedReview.length,rejectedReview.length > 0],['For Con: Completed',countStatus('conStatus','Completed')],
          ['For Con: Rejected',rejectedCon.length,rejectedCon.length > 0],['ยังไม่เคย Issue',unissued.length],['เลยกำหนด Plan Issue',m.overdueIssue.length,m.overdueIssue.length > 0],
          ['ยังไม่ถึงกำหนด Plan',unissued.length-m.overdueIssue.length],['% ยังไม่เคย Issue',pctOf(unissued.length,p.length)],['Issue แล้ว',p.length-unissued.length]
        ]));
        const rejectedTable = rows=>table(['Doc No','ชื่อเอกสาร','แผนก','ผู้จัดทำ','For Review','For Con'],
          rows.map(row=>[row.doc,row.name,row.discipline,row.creator,effectiveStatus(row,'reviewStatus'),effectiveStatus(row,'conStatus')]),
          {cellClass:(row,i,j)=>(j===4 || j===5) && norm(row[j])==='REJECTED'});
        html += section('รายการเอกสารสถานะ Rejected',
          '<div class="dash-note">ไม่นับ Rejected เมื่อ Revision ล่าสุดของขั้นเดียวกันใน Deliver_Rev อยู่หลัง Revision ที่ถูก Reject และ PM อนุมัติ A1/A2 แล้ว · หากไม่มีข้อมูล Revision ให้แสดง Rejected ไว้ก่อน และนำเข้าไฟล์ใหม่เพื่ออัปเดตข้อมูล · เอกสารอาจอยู่ในทั้งสองรายการ</div>' +
          (missingRevisions ? '<div class="dash-note ed2-alert">บางรายการไม่มีข้อมูล Revision ใน snapshot กรุณานำเข้าไฟล์ Summary Eng ใหม่เพื่อให้ตรวจสอบได้</div>' : '') +
          `<h4 style="margin:12px 0 8px;">For Review: Rejected (${rejectedReview.length} รายการ)</h4>${rejectedTable(rejectedReview)}` +
          `<h4 style="margin:12px 0 8px;">For Con: Rejected (${rejectedCon.length} รายการ)</h4>${rejectedTable(rejectedCon)}`);
        const approvalRangeValid = !approvalStart || !approvalEnd || approvalStart <= approvalEnd;
        const approvedInRange = m.approved.filter(row=>row.pmDate &&
          (!approvalStart || row.pmDate >= approvalStart) && (!approvalEnd || row.pmDate <= approvalEnd));
        html += section('สถานะการอนุมัติของ PM (A1/A2, Rev ล่าสุด)',kpis([
          ['เอกสารทั้งหมด',p.length],['PM อนุมัติแล้ว',approvedCount],['ยังไม่อนุมัติ',p.length-approvedCount],
          ['อยู่ใน Rev แต่ยังไม่อนุมัติ',latestCount-approvedCount],['ยังไม่ส่งเข้า Rev',p.length-latestCount],['% อนุมัติแล้ว',pctOf(approvedCount,p.length)]
        ]) + `<h4 style="margin:16px 0 8px;">รายการเอกสารที่ PM อนุมัติแล้ว (A1/A2, Revision ล่าสุด)</h4>
          <div class="db-toolbar">
            <label>วันที่เริ่ม <input id="ed2ApprovalStart" type="date" value="${esc(approvalStart)}"></label>
            <label>วันที่สิ้นสุด <input id="ed2ApprovalEnd" type="date" value="${esc(approvalEnd)}"></label>
          </div>
          <div class="dash-note">กรองตาม PM Approved Date รวมวันเริ่มและวันสิ้นสุด · เว้นว่างเพื่อไม่จำกัดด้านนั้น · ไม่รวมรายการที่ไม่มีวันที่อนุมัติ · ตัวเลขสรุปด้านบนไม่ถูกกรอง</div>` +
          (approvalRangeValid
            ? `<div class="dash-note">พบ ${approvedInRange.length} รายการ</div>` + table(['Doc No','ชื่อเอกสาร','Revision','PM Status','PM Approved Date','External Status','External Approved Date','Document Status'],approvedInRange.map(row=>[row.doc,row.name,row.revision,row.pmCode,row.pmDate,row.externalCode,row.externalDate,row.status]))
            : '<div class="dash-note ed2-alert" role="alert">วันที่เริ่มต้องไม่หลังวันที่สิ้นสุด</div>'));
        if(!isPm){
          const departmentNames = group(p,'discipline');
          html += section('Progress ตามแผนก',table(['แผนก','เอกสาร','Plan Progress','Actual Progress','ยังไม่เคย Issue','เลยกำหนด Plan'],departmentNames.map(name=>{
            const rows=p.filter(row=>row.discipline===name), missed=rows.filter(notIssued);
            return [name,rows.length,pct(average(rows,'plan')),pct(average(rows,'actual')),missed.length,missed.filter(row=>row.planIssue && row.planIssue<referenceDate).length];
          }),{cellClass:(row,i,j)=>j===3 && behindPlan(p.filter(item=>item.discipline===departmentNames[i])) || j===5 && row[5]>0}));
        }else{
          html += section('รายการเอกสาร Discipline PM',table(['Doc No','ชื่อเอกสาร','ผู้จัดทำ','Actual Issue','For Review','For Con','Plan Progress','Actual Progress'],p.map(row=>[row.doc,row.name,row.creator,row.actualIssue,effectiveStatus(row,'reviewStatus'),effectiveStatus(row,'conStatus'),pct(row.plan || 0),pct(row.actual || 0)]),{rowClass:(row,i)=>m.overdueIssue.includes(p[i]),cellClass:(row,i,j)=>j===7 && behindPlan([p[i]])}));
        }
        const statuses=['Completed','Rejected','อนุมัติแล้วหลัง Rejected','Lead Discipline','External Reviewer','-'];
        html += section('สถานะ For Review / For Con',table(['สถานะ','For Review','For Con'],statuses.concat(['อื่น ๆ']).map(status=>{
          const count=key=>status==='อื่น ๆ' ? p.filter(row=>!statuses.some(s=>norm(s)===norm(effectiveStatus(row,key)))).length : countStatus(key,status);
          return [status,count('reviewStatus'),count('conStatus')];
        }).concat([['รวม',p.length,p.length]])));
        if(!isPm){
          html += section('Rev ล่าสุด ตาม Document Status',table(['Document Status','จำนวนเอกสาร','สัดส่วน'],group(latest,'status').map(status=>{const n=latest.filter(row=>row.status===status).length;return [status,n,pctOf(n,latestCount)];})));
        }
        html += section('Approval Code (Rev ล่าสุด)',table(['Code','PM Approved','External Approved'],['A1','A2','-','อื่น ๆ'].map(code=>{
          const count=key=>latest.filter(row=>code==='อื่น ๆ' ? !['A1','A2',''].includes(norm(row[key])) && norm(row[key])!=='-' : code==='-' ? ['', '-'].includes(norm(row[key])) : norm(row[key])===code).length;
          return [code,count('pmCode'),count('externalCode')];
        }).concat([['รวม',latestCount,latestCount]])));
        html += section('Pending ตามผู้รับผิดชอบ',table(['ผู้รับผิดชอบ','Pending','เกินกำหนด'],group(pending,'person').map(name=>[name,pending.filter(row=>row.person===name).length,m.overduePending.filter(row=>row.person===name).length]),{cellClass:(row,i,j)=>j===2 && row[2]>0}));
        html += section('รายการเอกสาร Pending แยกตามผู้รับผิดชอบ',
          group(pending,'person').map(name=>{
            const rows = pending.filter(row=>row.person===name);
            return `<h4 style="margin:16px 0 8px;">${esc(name)} (${rows.length} รายการ)</h4>` +
              table(['Doc No','ชื่อเอกสาร','สถานะ','Issued to Backspace','Internal Due Date','Internal Approved','External Due Date','External Approved','เกินกำหนด'],rows.map(row=>[
                row.doc,row.name,row.status,row.issue,row.due,row.approved,row.externalDue,row.externalApproved,
                m.overduePending.includes(row) ? 'เกินกำหนด' : '-'
              ]),{rowClass:(row,i)=>m.overduePending.includes(rows[i]),cellClass:(row,i,j)=>j===8 && m.overduePending.includes(rows[i])});
          }).join('') || '<div class="dash-empty">ไม่พบรายการ Pending</div>');
        html += section('ตามผู้จัดทำ (Doc Creator)',table(['ผู้จัดทำ','เอกสาร','ยังไม่เคย Issue','Actual Progress'],group(p,'creator').map(name=>{const rows=p.filter(row=>row.creator===name);return [name,rows.length,rows.filter(notIssued).length,pct(average(rows,'actual'))];})));
        html += section('รายการเอกสารที่ยังไม่เคย Issue to Backspace',table(['Doc No','ชื่อเอกสาร','แผนก','ผู้จัดทำ','Plan Issue','For Review','For Con','Plan Progress','Actual Progress','สถานะ Plan Issue'],unissued.map(row=>[row.doc,row.name,row.discipline,row.creator,row.planIssue,effectiveStatus(row,'reviewStatus'),effectiveStatus(row,'conStatus'),pct(row.plan || 0),pct(row.actual || 0),m.overdueIssue.includes(row) ? 'เกินกำหนด' : row.planIssue ? 'ยังไม่เกินกำหนด' : 'ไม่ระบุแผน']),{rowClass:(row,i)=>m.overdueIssue.includes(unissued[i]),cellClass:(row,i,j)=>j===9 && m.overdueIssue.includes(unissued[i]) || j===8 && behindPlan([unissued[i]])}));
        if(isPm) html += section('รายการเอกสาร PM ที่ Pending',table(['Doc No','ชื่อเอกสาร','ผู้รับผิดชอบ','สถานะ','Internal Due Date','Internal Approved','External Due Date','External Approved'],pending.map(row=>[row.doc,row.name,row.person,row.status,row.due,row.approved,row.externalDue,row.externalApproved]),{rowClass:(row,i)=>m.overduePending.includes(pending[i])}));
      }
      html += '</div>';
      container.innerHTML=html;
      container.querySelector('#ed2Main').addEventListener('click',()=>{isPm=false;draw();});
      container.querySelector('#ed2Pm').addEventListener('click',()=>{isPm=true;draw();});
      container.querySelector('#ed2Date').addEventListener('change',event=>{if(event.target.value){referenceDate=event.target.value;draw();}});
      if(payload){
        container.querySelector('#ed2ApprovalStart').addEventListener('change',event=>{approvalStart=event.target.value;draw();});
        container.querySelector('#ed2ApprovalEnd').addEventListener('change',event=>{approvalEnd=event.target.value;draw();});
      }
      container.querySelector('#ed2File').addEventListener('change',event=>{const file=event.target.files[0]; if(file) choose(file);});
      container.querySelector('#ed2Save').addEventListener('click',save);
    }
    return load();
  }
  root.EngineeringDocumentV2 = {parseWorkbook,calculate,render};
  if(typeof module !== 'undefined' && module.exports) module.exports = root.EngineeringDocumentV2;
})(typeof globalThis !== 'undefined' ? globalThis : this);
