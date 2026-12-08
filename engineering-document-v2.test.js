const {test} = require('node:test');
const assert = require('node:assert/strict');
const {render} = require('./engineering-document-v2.js');

const escapeHtml = value=>String(value).replace(/[&<>"']/g, char=>({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[char]));

test('dashboard charts and highlights follow the selected date and dashboard', async ()=>{
  const payload = {
    progress:[
      {doc:'DOC-CVE-1', name:'Late', discipline:'CVE', planIssue:'2026-12-01', actualIssue:'', plan:0.8, actual:0.5},
      {doc:'DOC-EE-1', name:'Due today', discipline:'EE', planIssue:'2026-12-08', actualIssue:'', plan:0.4, actual:0.5},
      {doc:'DOC-CVE-2', name:'No date', discipline:'CVE', planIssue:'', actualIssue:'', plan:null, actual:null},
      {doc:'DOC-PM-1', name:'PM', discipline:'PM', planIssue:'2026-12-01', actualIssue:'', plan:0.5, actual:0.2}
    ],
    revisions:[],
    pending:[
      {doc:'DOC-CVE-1', name:'Late', person:'Reviewer', due:'2026-12-01', approved:''},
      {doc:'DOC-EE-1', name:'Due today', person:'Reviewer', due:'2026-12-08', approved:''},
      {doc:'DOC-CVE-2', name:'Approved', person:'Reviewer', due:'2026-12-01', approved:'2026-12-02'},
      {doc:'DOC-PM-1', name:'PM', person:'Manager', due:'2026-12-01', approved:''}
    ]
  };
  const handlers = {};
  const container = {
    innerHTML:'',
    querySelector(selector){ return {addEventListener:(event,handler)=>{ handlers[selector + ':' + event] = handler; }}; }
  };
  const oldFetch = global.fetch;
  global.fetch = async()=>({ok:true, json:async()=>[{payload,file_name:'test.xlsx',imported_at:'2026-12-08'}]});
  try{
    await render(container,{url:'',headers:{},todayISO:()=> '2026-12-08',escapeHtml,showToast:()=>{}});
    let html = container.innerHTML;
    assert.match(html,/Plan 80\.00% · <span class="ed2-alert">Actual 50\.00% · ต่ำกว่าแผน/);
    assert.match(html,/Plan 40\.00% · <span class="">Actual 50\.00%<\/span>/);
    assert.match(html,/3 รายการ · <span class="ed2-alert">เกินกำหนด 1/);
    assert.equal((html.match(/<tr class="ed2-overdue"><td>DOC-CVE-1/g) || []).length, 2);
    assert.doesNotMatch(html,/<tr class="ed2-overdue"><td>DOC-EE-1/);
    assert.match(html,/<td>ไม่ระบุแผน<\/td>/);

    handlers['#ed2Date:change']({target:{value:'2026-12-09'}});
    html = container.innerHTML;
    assert.match(html,/3 รายการ · <span class="ed2-alert">เกินกำหนด 2/);
    assert.equal((html.match(/<tr class="ed2-overdue"><td>DOC-EE-1/g) || []).length, 2);
    assert.doesNotMatch(html,/<tr class="ed2-overdue"><td>DOC-CVE-2/);

    handlers['#ed2Pm:click']();
    html = container.innerHTML;
    assert.match(html,/<h4>Progress เอกสาร PM<\/h4>/);
    assert.match(html,/Plan 50\.00% · <span class="ed2-alert">Actual 20\.00%/);
    assert.match(html,/Manager<\/b><span>1 รายการ · <span class="ed2-alert">เกินกำหนด 1/);
    assert.match(html,/<tr class="ed2-overdue"><td>DOC-PM-1/);
    assert.doesNotMatch(html,/<b>Reviewer<\/b>/);
  }finally{
    global.fetch = oldFetch;
  }
});
