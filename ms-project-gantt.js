(function(root){
  'use strict';

  // ===================================================================================
  // Core: dates, calendar, MS Project XML (MSPDI) import/export and CPM scheduling.
  // Dates are kept as 'YYYY-MM-DD' strings; arithmetic uses UTC day numbers.
  // ===================================================================================
  const DAY_MS = 86400000;
  const LINK_TYPES = ['FF','FS','SF','SS']; // MSPDI PredecessorLink/Type 0..3
  const CONSTRAINTS = [
    {v:0, label:'As soon as possible'},
    {v:1, label:'As late as possible'},
    {v:2, label:'Must start on'},
    {v:3, label:'Must finish on'},
    {v:4, label:'Start no earlier than'},
    {v:6, label:'Finish no earlier than'}
  ];
  const hasConstraintDate = type => type !== 0 && type !== 1;
  const toDayNum = iso => Math.floor(Date.UTC(+iso.slice(0,4), +iso.slice(5,7) - 1, +iso.slice(8,10)) / DAY_MS);
  const toIso = day => new Date(day * DAY_MS).toISOString().slice(0,10);
  const isIsoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && toIso(toDayNum(value)) === value;
  const weekdayOf = day => ((day % 7) + 7 + 4) % 7; // 1970-01-01 was a Thursday (getUTCDay 4)

  function decodeXml(value){
    return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (match, entity)=>{
      const named = {lt:'<', gt:'>', amp:'&', quot:'"', apos:"'"}[entity.toLowerCase()];
      if(named) return named;
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    });
  }
  const encodeXml = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
  function tagText(block, name){
    const match = block.match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>'));
    return match ? decodeXml(match[1]).trim() : null;
  }
  function tagBlocks(block, name){
    const re = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'g');
    const out = []; let match;
    while((match = re.exec(block))) out.push(match[1]);
    return out;
  }
  const NESTED_TASK_BLOCKS = /<(PredecessorLink|Baseline|ExtendedAttribute|TimephasedData|OutlineCode)>[\s\S]*?<\/\1>/g;
  const datePart = value => value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0,10) : null;
  function durationHours(value){
    const match = /^-?PT(\d+(?:\.\d+)?)H(\d+(?:\.\d+)?)M(\d+(?:\.\d+)?)S$/.exec(value || '');
    return match ? Number(match[1]) + Number(match[2]) / 60 + Number(match[3]) / 3600 : 0;
  }

  function parseMsProjectXml(xml){
    if(typeof xml !== 'string' || !/<Project[\s>]/.test(xml)) throw new Error('ไฟล์นี้ไม่ใช่ MS Project XML (ต้อง Save As เป็น XML จาก MS Project)');
    const tasksStart = xml.indexOf('<Tasks>');
    const calendarsStart = xml.indexOf('<Calendars>');
    const headerEnd = [calendarsStart, tasksStart].filter(index=>index >= 0).reduce((a,b)=>Math.min(a,b), xml.length);
    const header = xml.slice(0, headerEnd);
    const minutesPerDay = Number(tagText(header,'MinutesPerDay')) || 480;
    const calendarUid = tagText(header,'CalendarUID') || '1';

    const calendarsXml = tagText(xml.replace(/<Tasks>[\s\S]*$/,''), 'Calendars') || '';
    const calendars = tagBlocks(calendarsXml, 'Calendar');
    const calXml = calendars.find(block=>tagText(block.replace(/<WeekDays>[\s\S]*$/,''),'UID') === calendarUid) || calendars[0] || '';
    const calendar = {name: tagText(calXml.replace(/<WeekDays>[\s\S]*$/,''),'Name') || 'Standard', workWeek:[true,true,true,true,true,true,true], holidays:[]};
    if(calXml){
      const days = tagBlocks(calXml, 'WeekDay');
      const weekly = days.filter(day=>Number(tagText(day,'DayType')) >= 1);
      if(weekly.length){
        calendar.workWeek = [false,true,true,true,true,true,false];
        weekly.forEach(day=>{ calendar.workWeek[Number(tagText(day,'DayType')) - 1] = tagText(day,'DayWorking') === '1'; });
      }
      const addHoliday = (block, name)=>{
        const from = datePart(tagText(block,'FromDate')), to = datePart(tagText(block,'ToDate'));
        if(from && to && tagText(block,'DayWorking') === '0') calendar.holidays.push({from, to, name: name || ''});
      };
      days.filter(day=>tagText(day,'DayType') === '0').forEach(day=>addHoliday(day, ''));
      tagBlocks(calXml, 'Exception').forEach(block=>addHoliday(block, tagText(block,'Name')));
      if(!calendar.workWeek.some(Boolean)) calendar.workWeek = [true,true,true,true,true,true,true];
    }

    const tasks = [];
    let projectSummary = null;
    tagBlocks(tasksStart >= 0 ? xml.slice(tasksStart) : '', 'Task').forEach(block=>{
      const direct = block.replace(NESTED_TASK_BLOCKS, '');
      if(tagText(direct,'IsNull') === '1') return;
      const uid = Number(tagText(direct,'UID'));
      const level = Number(tagText(direct,'OutlineLevel'));
      if(!Number.isFinite(uid)) return;
      if(level === 0 || uid === 0){ projectSummary = direct; return; }
      const hours = durationHours(tagText(direct,'Duration'));
      const days = hours * 60 / minutesPerDay;
      const baseline = tagBlocks(block,'Baseline').find(b=>tagText(b,'Number') === '0');
      const ctype = Number(tagText(direct,'ConstraintType')) || 0;
      if(!CONSTRAINTS.some(c=>c.v === ctype)){
        throw new Error('ไม่รองรับ ConstraintType ' + ctype + ' ของ Task UID ' + uid + ' จึงไม่สามารถนำเข้าโดยรักษาแผนเดิมได้');
      }
      tasks.push({
        uid,
        name: tagText(direct,'Name') || '',
        level: Math.max(1, level || 1),
        dur: Math.max(0, Math.ceil(days - 1e-6)),
        milestone: tagText(direct,'Milestone') === '1' || days === 0 && tagText(direct,'Summary') !== '1',
        pct: Math.max(0, Math.min(100, Number(tagText(direct,'PercentComplete')) || 0)),
        ctype,
        cdate: datePart(tagText(direct,'ConstraintDate')),
        preds: tagBlocks(block,'PredecessorLink').map(link=>{
          const format = Number(tagText(link,'LagFormat')) || 7;
          const raw = Number(tagText(link,'LinkLag')) || 0; // tenths of a minute
          // LagFormat 19/20 = percent of predecessor duration; everything else is a time unit.
          const lag = (format === 19 || format === 20) ? 0 : raw / 10 / minutesPerDay;
          return {uid: Number(tagText(link,'PredecessorUID')), type: LINK_TYPES[Number(tagText(link,'Type'))] || 'FS', lag: Math.round(lag)};
        }).filter(link=>Number.isFinite(link.uid)),
        start: datePart(tagText(direct,'Start')),
        finish: datePart(tagText(direct,'Finish')),
        bStart: baseline ? datePart(tagText(baseline,'Start')) : null,
        bFinish: baseline ? datePart(tagText(baseline,'Finish')) : null,
        notes: tagText(direct,'Notes') || ''
      });
    });
    if(!tasks.length) throw new Error('ไม่พบ Task ในไฟล์ MS Project XML');
    const projectStart = datePart(tagText(header,'StartDate')) || tasks.map(task=>task.start).filter(Boolean).sort()[0] || toIso(Math.floor(Date.now() / DAY_MS));
    tasks.forEach(task=>{ if(!hasConstraintDate(task.ctype)) task.cdate = null; });
    return {
      name: tagText(header,'Title') || tagText(header,'Name') || (projectSummary && tagText(projectSummary,'Name')) || 'Project',
      start: projectStart,
      minutesPerDay,
      calendar,
      tasks
    };
  }

  function makeCalendar(calendar, anchorIso){
    const workWeek = calendar && Array.isArray(calendar.workWeek) && calendar.workWeek.some(Boolean) ? calendar.workWeek : [true,true,true,true,true,true,true];
    const holidays = new Set();
    ((calendar && calendar.holidays) || []).forEach(range=>{
      if(!isIsoDate(range.from) || !isIsoDate(range.to)) return;
      for(let day = toDayNum(range.from), end = Math.min(toDayNum(range.to), toDayNum(range.from) + 3660); day <= end; day++) holidays.add(day);
    });
    const isWork = day => workWeek[weekdayOf(day)] && !holidays.has(day);
    const base = toDayNum(anchorIso) - 3000;
    const span = 12000;
    const workDays = [];
    const indexOfDay = new Int32Array(span + 1);
    for(let offset = 0; offset <= span; offset++){
      indexOfDay[offset] = workDays.length;
      if(isWork(base + offset)) workDays.push(base + offset);
    }
    if(!workDays.length) throw new Error('ปฏิทินไม่มีวันทำงาน');
    // index(day) = position of the first working day on/after `day` (the start of that working day).
    const index = day => indexOfDay[Math.max(0, Math.min(span, day - base))];
    const dayAt = i => workDays[Math.max(0, Math.min(workDays.length - 1, i))];
    return {isWork, index, dayAt, contains: day=>day >= base && day < base + span, workdaysBetween: (fromDay, toDayInclusive) => index(toDayInclusive + 1) - index(fromDay)};
  }

  function linkedStart(type, lag, start, finish, duration){
    return (type[0] === 'F' ? finish : start) + lag - (type[1] === 'F' ? duration : 0);
  }

  function structure(tasks){
    const n = tasks.length;
    const parent = new Array(n).fill(-1);
    const children = Array.from({length:n}, ()=>[]);
    const stack = [];
    tasks.forEach((task, i)=>{
      while(stack.length && tasks[stack[stack.length - 1]].level >= task.level) stack.pop();
      if(stack.length){ parent[i] = stack[stack.length - 1]; children[parent[i]].push(i); }
      stack.push(i);
    });
    return {parent, children, isSummary: i => children[i].length > 0};
  }

  function normalizeLevels(tasks){
    let prev = 0;
    tasks.forEach(task=>{
      task.level = Math.max(1, Math.min(Math.round(Number(task.level) || 1), prev + 1));
      prev = task.level;
    });
  }

  function schedule(model){
    const tasks = model.tasks;
    normalizeLevels(tasks);
    const n = tasks.length;
    const cal = makeCalendar(model.calendar, model.start);
    const {parent, children, isSummary} = structure(tasks);
    const byUid = new Map(tasks.map((task, i)=>[task.uid, i]));
    const ancestors = i => { const out = []; for(let p = parent[i]; p >= 0; p = parent[p]) out.push(p); return out; };
    const anc = tasks.map((_, i)=>ancestors(i));
    const dur = i => isSummary(i) || tasks[i].milestone ? 0 : Math.max(0, Math.round(Number(tasks[i].dur) || 0));
    const P0 = cal.index(toDayNum(model.start));
    const finishPoint = (iso, d) => cal.index(toDayNum(iso)) + (d > 0 ? 1 : 0);
    // Links that apply to leaf i: its own and those of every ancestor summary.
    const leafLinks = tasks.map((task, i)=>{
      if(isSummary(i)) return [];
      return [i].concat(anc[i]).flatMap(owner=>(tasks[owner].preds || []).map(link=>({p: byUid.get(link.uid), type: link.type, lag: Math.round(Number(link.lag) || 0)})))
        .filter(link=>link.p !== undefined && link.p !== i && !anc[i].includes(link.p));
    });
    const s = new Array(n).fill(P0), e = new Array(n).fill(P0);
    const rollup = (a, b, lateMode)=>{
      for(let i = n - 1; i >= 0; i--){
        if(!isSummary(i)) continue;
        a[i] = Math.min(...children[i].map(c=>a[c]));
        b[i] = Math.max(...children[i].map(c=>b[c]));
      }
    };
    let loop = false;
    for(let iter = 0; ; iter++){
      if(iter > n + 5){ loop = true; break; }
      let changed = false;
      for(let i = 0; i < n; i++){
        if(isSummary(i)) continue;
        const task = tasks[i], d = dur(i);
        let start = P0;
        const cdate = isIsoDate(task.cdate) ? task.cdate : null;
        if(cdate && (task.ctype === 4)) start = Math.max(start, cal.index(toDayNum(cdate)));
        if(cdate && (task.ctype === 6)) start = Math.max(start, finishPoint(cdate, d) - d);
        leafLinks[i].forEach(link=>{
          const p = link.p;
          if(LINK_TYPES.includes(link.type)) start = Math.max(start,linkedStart(link.type,link.lag,s[p],e[p],d));
        });
        if(cdate && task.ctype === 2) start = cal.index(toDayNum(cdate));
        if(cdate && task.ctype === 3) start = finishPoint(cdate, d) - d;
        if(start !== s[i] || e[i] !== start + d){ s[i] = start; e[i] = start + d; changed = true; }
      }
      rollup(s, e);
      if(!changed && iter > 0) break;
    }

    // Backward pass for float / critical path.
    const projectEnd = n ? Math.max(...e) : P0;
    const lf = new Array(n).fill(projectEnd), ls = tasks.map((_, i)=>projectEnd - dur(i));
    const succLinks = [];
    tasks.forEach((task, j)=>(task.preds || []).forEach(link=>{
      const p = byUid.get(link.uid);
      if(p !== undefined && p !== j) succLinks.push({p, t: j, type: link.type, lag: Math.round(Number(link.lag) || 0)});
    }));
    if(!loop){
      for(let iter = 0; iter <= n + 5; iter++){
        let changed = false;
        for(let i = 0; i < n; i++){
          if(isSummary(i)) continue;
          const d = dur(i);
          const owners = [i].concat(anc[i]);
          let late = projectEnd;
          if((tasks[i].ctype === 2 || tasks[i].ctype === 3) && isIsoDate(tasks[i].cdate)){
            late = Math.min(late, e[i]);
          }
          succLinks.forEach(link=>{
            if(!owners.includes(link.p) || link.t === i || anc[i].includes(link.t) || anc[link.t] && anc[link.t].includes(i)) return;
            const fromAncestor = link.p !== i;
            if(fromAncestor && (link.type === 'SS' || link.type === 'SF') && s[i] !== s[link.p]) return;
            if(link.type === 'FS') late = Math.min(late, ls[link.t] - link.lag);
            else if(link.type === 'SS') late = Math.min(late, ls[link.t] - link.lag + d);
            else if(link.type === 'FF') late = Math.min(late, lf[link.t] - link.lag);
            else if(link.type === 'SF') late = Math.min(late, lf[link.t] - link.lag + d);
          });
          if(late !== lf[i]){ lf[i] = late; ls[i] = late - d; changed = true; }
        }
        rollup(ls, lf);
        if(!changed && iter > 0) break;
      }
    }

    // Place ALAP tasks against the actual dates of their successors, without moving
    // ASAP successors or changing the project's original finish.
    const earlyStart = s.slice(), earlyFinish = e.slice();
    const lastProjectDay = Math.max(P0, ...tasks.map((_, i)=>isSummary(i) ? P0 : (e[i] > s[i] ? e[i] - 1 : s[i])));
    if(!loop){
      for(let iter = 0; iter <= n + 5; iter++){
        let changed = false;
        for(let i = n - 1; i >= 0; i--){
          if(isSummary(i) || tasks[i].ctype !== 1) continue;
          const d = dur(i);
          let latestFinish = d === 0 ? lastProjectDay : projectEnd;
          for(let successor = 0; successor < n; successor++){
            if(isSummary(successor)) continue;
            leafLinks[successor].forEach(link=>{
              const p = link.p;
              if(p !== i && !anc[i].includes(p)) return;
              if(p !== i && (link.type === 'SS' || link.type === 'SF')){
                const limit = (link.type === 'SS' ? s[successor] : e[successor]) - link.lag;
                const otherStart = tasks.reduce((min, _, j)=>
                  j !== i && !isSummary(j) && anc[j].includes(p) ? Math.min(min, s[j]) : min, Infinity);
                if(otherStart <= limit) return;
              }
              if(link.type === 'FS') latestFinish = Math.min(latestFinish, s[successor] - link.lag);
              else if(link.type === 'FF') latestFinish = Math.min(latestFinish, e[successor] - link.lag);
              else if(link.type === 'SS') latestFinish = Math.min(latestFinish, s[successor] - link.lag + d);
              else if(link.type === 'SF') latestFinish = Math.min(latestFinish, e[successor] - link.lag + d);
            });
          }
          const finish = Math.max(earlyFinish[i], latestFinish);
          if(finish !== e[i]){
            e[i] = finish;
            s[i] = finish - d;
            rollup(s, e);
            changed = true;
          }
        }
        if(!changed) break;
      }
    }

    tasks.forEach((task, i)=>{
      const summary = isSummary(i);
      task.summary = summary;
      task.span = e[i] - s[i]; // displayed duration; summaries keep their own dur/milestone for when they are outdented again
      if(!summary && dur(i) === 0) task.milestone = true;
      task.start = toIso(cal.dayAt(s[i]));
      task.finish = e[i] > s[i] ? toIso(cal.dayAt(e[i] - 1)) : task.start;
      task.float = summary ? 0 : lf[i] - earlyFinish[i];
    });
    // Weight % (share of the whole project, entered on leaf tasks). When any leaf has one, summaries show
    // the sum of their leaves and roll % Done up by weight; otherwise % Done rolls up by duration as before.
    const weighted = tasks.some((task, i)=>!isSummary(i) && Number(task.weight) > 0);
    for(let i = n - 1; i >= 0; i--){
      if(!isSummary(i)) {
        tasks[i].critical = !loop && tasks[i].float <= 0;
        tasks[i].wsum = Number(tasks[i].weight) > 0 ? Number(tasks[i].weight) : 0;
        continue;
      }
      const kids = children[i].map(c=>tasks[c]);
      tasks[i].float = Math.min(...kids.map(k=>k.float));
      tasks[i].critical = kids.some(k=>k.critical);
      tasks[i].wsum = kids.reduce((sum, k)=>sum + k.wsum, 0);
      if(weighted && tasks[i].wsum > 0){
        tasks[i].pct = Math.round(kids.reduce((sum, k)=>sum + k.pct * k.wsum, 0) / tasks[i].wsum);
        continue;
      }
      const weight = kids.reduce((sum, k)=>sum + Math.max(1, k.span), 0);
      tasks[i].pct = Math.round(kids.reduce((sum, k)=>sum + k.pct * Math.max(1, k.span), 0) / weight);
    }
    // Outline numbers / WBS from the hierarchy.
    const counters = [];
    tasks.forEach(task=>{
      counters.length = task.level;
      counters[task.level - 1] = (counters[task.level - 1] || 0) + 1;
      for(let k = 0; k < task.level - 1; k++) if(!counters[k]) counters[k] = 1;
      task.wbs = counters.slice(0, task.level).join('.');
    });
    const finishes = tasks.map(task=>task.finish).sort();
    return {loop, calendar: cal, projectStart: model.start, projectFinish: finishes[finishes.length - 1] || model.start, parent, children,
      earlyStart: earlyStart.map(value=>value - P0), earlyFinish: earlyFinish.map(value=>value - P0),
      lateStart: ls.map(value=>value - P0), lateFinish: lf.map(value=>value - P0)};
  }

  function networkDiagram(model, info){
    const tasks = model.tasks;
    const byUid = new Map(tasks.map((task, index)=>[task.uid, index]));
    const linkedSummaries = new Set();
    const links = [], missing = [];
    tasks.forEach((task, to)=>(task.preds || []).forEach(link=>{
      const from = byUid.get(link.uid);
      if(from === undefined){ missing.push({to, uid:link.uid}); return; }
      if(tasks[from].summary) linkedSummaries.add(from);
      if(task.summary) linkedSummaries.add(to);
      const type = link.type || 'FS', lag = Math.round(Number(link.lag) || 0);
      const predecessorPoint = type[0] === 'S' ? info.earlyStart[from] : info.earlyFinish[from];
      const successorPoint = type[1] === 'F' ? info.earlyFinish[to] : info.earlyStart[to];
      links.push({from, to, type, lag, critical:!tasks[from].summary && !task.summary &&
        tasks[from].critical && task.critical && predecessorPoint + lag === successorPoint});
    }));
    const nodes = tasks.map((task, index)=>index).filter(index=>!tasks[index].summary || linkedSummaries.has(index));
    const incoming = new Map(nodes.map(index=>[index, 0]));
    const outgoing = new Map(nodes.map(index=>[index, []]));
    links.forEach(link=>{ incoming.set(link.to, incoming.get(link.to) + 1); outgoing.get(link.from).push(link); });
    const queue = nodes.filter(index=>incoming.get(index) === 0);
    const depth = new Map(nodes.map(index=>[index, 0]));
    for(let i = 0; i < queue.length; i++){
      const index = queue[i];
      outgoing.get(index).forEach(link=>{
        depth.set(link.to, Math.max(depth.get(link.to), depth.get(index) + 1));
        incoming.set(link.to, incoming.get(link.to) - 1);
        if(incoming.get(link.to) === 0) queue.push(link.to);
      });
    }
    return {nodes, links, missing, depth, loop:info.loop || queue.length !== nodes.length, hasSummaryLinks:linkedSummaries.size > 0};
  }

  function layoutNetwork(graph){
    const columns = [], rows = new Map();
    graph.nodes.forEach(index=>{
      const depth = graph.depth.get(index);
      if(!columns[depth]) columns[depth] = [];
      rows.set(index, columns[depth].length);
      columns[depth].push(index);
    });
    const rowCount = Math.max(...columns.map(column=>column.length));
    const rowTracks = Array.from({length:rowCount}, ()=>({segments:[], laneEnds:[]}));
    const gaps = Array.from({length:Math.max(0, columns.length - 1)}, ()=>({routes:[], laneEnds:[]}));
    const routes = graph.links.map(link=>{
      const fromDepth = graph.depth.get(link.from), toDepth = graph.depth.get(link.to);
      const gap = Math.floor((fromDepth + toDepth - 1) / 2);
      const fromRow = rows.get(link.from), toRow = rows.get(link.to);
      const start = fromDepth * 2 + 1, middle = gap * 2 + 2, end = toDepth * 2;
      const first = {row:fromRow, start, end:fromRow === toRow ? end : middle};
      const last = fromRow === toRow ? first : {row:toRow, start:middle, end};
      rowTracks[fromRow].segments.push(first);
      if(last !== first) rowTracks[toRow].segments.push(last);
      const route = {link, gap, first, last, lane:null};
      return route;
    });
    const rowY = [];
    rowTracks.forEach((row, i)=>{
      row.segments.sort((a,b)=>a.start - b.start || a.end - b.end);
      row.segments.forEach(segment=>{
        let lane = row.laneEnds.findIndex(lastEnd=>lastEnd < segment.start);
        if(lane < 0) lane = row.laneEnds.length;
        row.laneEnds[lane] = segment.end;
        segment.lane = lane;
      });
      row.height = Math.max(112, 20 + Math.max(0, row.laneEnds.length - 1) * 10);
      rowY[i] = i ? rowY[i - 1] + rowTracks[i - 1].height + 38 : 30;
    });
    const trackY = segment=>{
      const row = rowTracks[segment.row];
      return rowY[segment.row] + (row.height - Math.max(0, row.laneEnds.length - 1) * 10) / 2 + segment.lane * 10;
    };
    routes.forEach(route=>{
      route.y1 = trackY(route.first);
      route.y2 = trackY(route.last);
      if(route.y1 !== route.y2) gaps[route.gap].routes.push(route);
    });
    gaps.forEach(gap=>{
      gap.routes.sort((a,b)=>Math.min(a.y1,a.y2) - Math.min(b.y1,b.y2) || Math.max(a.y1,a.y2) - Math.max(b.y1,b.y2));
      gap.routes.forEach(route=>{
        const start = Math.min(route.y1, route.y2), end = Math.max(route.y1, route.y2);
        let lane = gap.laneEnds.findIndex(lastEnd=>lastEnd < start);
        if(lane < 0) lane = gap.laneEnds.length;
        gap.laneEnds[lane] = end;
        route.lane = lane;
      });
      gap.width = Math.max(90, 40 + Math.max(0, gap.laneEnds.length - 1) * 10);
    });
    const columnX = [30];
    gaps.forEach((gap, i)=>columnX.push(columnX[i] + 200 + gap.width));
    const positions = new Map(graph.nodes.map(index=>{
      const row = rows.get(index);
      return [index, {x:columnX[graph.depth.get(index)], y:rowY[row], height:rowTracks[row].height}];
    }));
    routes.forEach(route=>{
      const a = positions.get(route.link.from), b = positions.get(route.link.to), gap = gaps[route.gap];
      const mid = columnX[route.gap] + 200 + (route.lane === null ? gap.width / 2 :
        (gap.width - (gap.laneEnds.length - 1) * 10) / 2 + route.lane * 10);
      route.mid = mid;
      route.path = `M${a.x + 200} ${route.y1} H${mid} V${route.y2} H${b.x}`;
    });
    return {positions, routes, width:columnX[columnX.length - 1] + 290, height:rowY[rowCount - 1] + rowTracks[rowCount - 1].height + 68};
  }

  function formatPred(link, rowOf){
    const row = rowOf(link.uid);
    if(!row) return '';
    const lag = Math.round(Number(link.lag) || 0);
    if(link.type === 'FS' && !lag) return String(row);
    return row + link.type + (lag ? (lag > 0 ? '+' : '') + lag + 'd' : '');
  }
  function parsePreds(text, uidOfRow){
    const out = [];
    String(text || '').split(/[,;]/).map(part=>part.trim()).filter(Boolean).forEach(part=>{
      const match = /^(\d+)\s*(FS|SS|FF|SF)?\s*(?:([+-])\s*(\d+)\s*(?:d|day|days|วัน|ed|edays)?)?$/i.exec(part);
      if(!match) throw new Error('รูปแบบ Predecessor ไม่ถูกต้อง: "' + part + '" (เช่น 3, 5SS, 7FF+2, 2FS-1d)');
      const uid = uidOfRow(Number(match[1]));
      if(uid === undefined) throw new Error('ไม่พบแถวที่ ' + match[1]);
      const lag = match[3] ? (match[3] === '-' ? -1 : 1) * Number(match[4]) : 0;
      const type = (match[2] || 'FS').toUpperCase();
      if(!out.some(link=>link.uid === uid)) out.push({uid, type, lag});
    });
    return out;
  }

  function toMsProjectXml(model){
    schedule(model);
    const mpd = Number(model.minutesPerDay) || 480;
    const startTime = '08:00:00';
    const endMinutes = 8 * 60 + mpd;
    const endTime = String(Math.floor(endMinutes / 60) % 24).padStart(2,'0') + ':' + String(endMinutes % 60).padStart(2,'0') + ':00';
    const hours = days => 'PT' + Math.round(days * mpd / 60) + 'H0M0S';
    const tasks = model.tasks;
    const finish = tasks.map(task=>task.finish).sort().pop() || model.start;
    const workWeek = (model.calendar && model.calendar.workWeek) || [true,true,true,true,true,true,true];
    const line = (name, value) => '<' + name + '>' + encodeXml(value) + '</' + name + '>';
    let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Project xmlns="http://schemas.microsoft.com/project">\n';
    xml += [line('SaveVersion',14), line('Name',model.name), line('Title',model.name), line('ScheduleFromStart',1),
      line('StartDate',model.start + 'T' + startTime), line('FinishDate',finish + 'T' + endTime), line('CalendarUID',1),
      line('DefaultStartTime',startTime), line('DefaultFinishTime',endTime), line('MinutesPerDay',mpd),
      line('MinutesPerWeek',mpd * workWeek.filter(Boolean).length), line('DaysPerMonth',20), line('DurationFormat',7)].map(x=>'  ' + x).join('\n') + '\n';
    xml += '  <Calendars>\n    <Calendar>\n      <UID>1</UID>\n      ' + line('Name',(model.calendar && model.calendar.name) || 'Standard') + '\n      <IsBaseCalendar>1</IsBaseCalendar>\n      <BaseCalendarUID>-1</BaseCalendarUID>\n      <WeekDays>\n';
    workWeek.forEach((working, index)=>{
      xml += '        <WeekDay><DayType>' + (index + 1) + '</DayType><DayWorking>' + (working ? 1 : 0) + '</DayWorking>' +
        (working ? '<WorkingTimes><WorkingTime><FromTime>' + startTime + '</FromTime><ToTime>' + endTime + '</ToTime></WorkingTime></WorkingTimes>' : '') + '</WeekDay>\n';
    });
    xml += '      </WeekDays>\n';
    const holidays = ((model.calendar && model.calendar.holidays) || []).filter(h=>isIsoDate(h.from) && isIsoDate(h.to));
    if(holidays.length){
      xml += '      <Exceptions>\n' + holidays.map(h=>'        <Exception><EnteredByOccurrences>0</EnteredByOccurrences><TimePeriod><FromDate>' + h.from + 'T00:00:00</FromDate><ToDate>' + h.to + 'T23:59:00</ToDate></TimePeriod><Occurrences>1</Occurrences>' + line('Name', h.name || 'Holiday') + '<Type>1</Type><DayWorking>0</DayWorking></Exception>').join('\n') + '\n      </Exceptions>\n';
    }
    xml += '    </Calendar>\n  </Calendars>\n  <Tasks>\n';
    const projectDays = makeCalendar(model.calendar, model.start).workdaysBetween(toDayNum(model.start), toDayNum(finish));
    xml += '    <Task><UID>0</UID><ID>0</ID>' + line('Name',model.name) + '<Type>1</Type><IsNull>0</IsNull><OutlineNumber>0</OutlineNumber><OutlineLevel>0</OutlineLevel><Start>' + model.start + 'T' + startTime + '</Start><Finish>' + finish + 'T' + endTime + '</Finish><Duration>' + hours(projectDays) + '</Duration><DurationFormat>7</DurationFormat><Summary>1</Summary></Task>\n';
    tasks.forEach((task, index)=>{
      const milestone = !task.summary && task.milestone;
      const parts = [line('UID',task.uid), line('ID',index + 1), line('Name',task.name), '<Type>1</Type><IsNull>0</IsNull>',
        line('WBS',task.wbs), line('OutlineNumber',task.wbs), line('OutlineLevel',task.level),
        line('Start',task.start + 'T' + startTime), line('Finish',task.finish + 'T' + (milestone ? startTime : endTime)),
        line('Duration',hours(task.span)), '<DurationFormat>7</DurationFormat>',
        line('Milestone',milestone ? 1 : 0), line('Summary',task.summary ? 1 : 0), line('Critical',task.critical ? 1 : 0),
        line('PercentComplete',Math.round(task.pct || 0)), line('ConstraintType',task.summary ? 0 : task.ctype || 0)];
      if(!task.summary && hasConstraintDate(task.ctype || 0) && isIsoDate(task.cdate)) parts.push(line('ConstraintDate',task.cdate + 'T' + (task.ctype === 3 || task.ctype === 6 ? endTime : startTime)));
      if(task.notes) parts.push(line('Notes',task.notes));
      (task.preds || []).forEach(link=>{
        if(!tasks.some(t=>t.uid === link.uid)) return;
        parts.push('<PredecessorLink><PredecessorUID>' + link.uid + '</PredecessorUID><Type>' + LINK_TYPES.indexOf(link.type) + '</Type><CrossProject>0</CrossProject><LinkLag>' + Math.round((Number(link.lag) || 0) * mpd * 10) + '</LinkLag><LagFormat>7</LagFormat></PredecessorLink>');
      });
      if(isIsoDate(task.bStart) && isIsoDate(task.bFinish)){
        parts.push('<Baseline><Number>0</Number><Start>' + task.bStart + 'T' + startTime + '</Start><Finish>' + task.bFinish + 'T' + (task.bStart === task.bFinish && milestone ? startTime : endTime) + '</Finish></Baseline>');
      }
      xml += '    <Task>' + parts.join('') + '</Task>\n';
    });
    xml += '  </Tasks>\n</Project>\n';
    return xml;
  }

  // Print an HTML document through a hidden iframe (no popup blocker); used by the Gantt and S-Curve pages.
  function printDocument(title, bodyHtml, extraCss, paper){
    if(typeof document === 'undefined') return;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${encodeXml(title)}</title><style>
      @page{size:${paper || 'A3'} landscape;margin:8mm;}
      *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
      body{margin:0;font-family:Inter,Sarabun,Tahoma,sans-serif;color:#1E2A3E;font-size:10px;}
      h1{font-size:15px;margin:0 0 3px;} .meta{color:#555;margin-bottom:6px;display:flex;flex-wrap:wrap;gap:4px 14px;}
      table{border-collapse:collapse;width:100%;font-size:inherit;} thead{display:table-header-group;} tr{page-break-inside:avoid;break-inside:avoid;}
      th{background:#EEF2F7;font-weight:800;text-align:left;border:1px solid #CBD5E1;padding:3px 4px;}
      td{border:1px solid #E2E8F0;padding:2px 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      ${extraCss || ''}
    </style></head><body>${bodyHtml}</body></html>`);
    doc.close();
    const run = ()=>{
      try{ frame.contentWindow.focus(); frame.contentWindow.print(); }finally{ setTimeout(()=>frame.remove(), 1000); }
    };
    // Let images (S-Curve chart) decode before printing.
    const images = [...doc.images];
    Promise.all(images.map(img=>img.complete ? null : new Promise(resolve=>{ img.onload = img.onerror = resolve; }))).then(()=>setTimeout(run, 50));
  }

  // Lists this page's data kept in the browser's localStorage (drafts, settings) with a delete button each.
  // items: [{key, label, describe(parsedValue) -> text}]; hidden when nothing is stored.
  function renderLocalStore(box, items, esc, onDeleted){
    if(!box || typeof localStorage === 'undefined') return;
    const rows = items.map(item=>{
      let raw = null;
      try{ raw = localStorage.getItem(item.key); }catch(e){}
      if(raw === null) return null;
      let parsed = null, detail = '';
      try{ parsed = JSON.parse(raw); detail = item.describe ? item.describe(parsed) || '' : ''; }catch(e){}
      const localTime = iso=>{ const d = new Date(iso); if(isNaN(d)) return ''; const p = n=>String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
      const savedAt = parsed && parsed.savedAt ? 'บันทึกในเครื่อง ' + localTime(parsed.savedAt) : '';
      return {item, size: (raw.length * 2 / 1024).toFixed(1), detail, savedAt};
    }).filter(Boolean);
    box.hidden = !rows.length;
    if(!rows.length){ box.innerHTML = ''; return; }
    box.innerHTML = `<b>💾 ข้อมูลที่เก็บในเครื่องนี้ (localStorage)</b>` + rows.map(r=>`<span class="ls-item" title="${esc(r.item.key)} · ${r.size} KB">
      ${esc(r.item.label)}${r.detail ? ' · ' + esc(r.detail) : ''}${r.savedAt ? ' · ' + esc(r.savedAt) : ''}
      <button type="button" class="btn btn-ghost" data-ls-del="${esc(r.item.key)}" title="ลบข้อมูลนี้ออกจากเครื่อง">🗑 ลบ</button></span>`).join('');
    box.querySelectorAll('[data-ls-del]').forEach(button=>button.addEventListener('click', ()=>{
      const item = items.find(i=>i.key === button.dataset.lsDel);
      if(!confirm('ลบ "' + item.label + '" ออกจากเครื่องนี้ใช่หรือไม่?\n(ไม่กระทบข้อมูลที่บันทึกขึ้นระบบแล้ว)' + (item.warn ? '\n' + item.warn : ''))) return;
      try{ localStorage.removeItem(item.key); }catch(e){}
      renderLocalStore(box, items, esc, onDeleted);
      if(onDeleted) onDeleted(item.key);
    }));
  }
  const LOCAL_STORE_CSS = `.ls-bar{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;font-size:11.5px;color:var(--muted);margin-bottom:8px;padding:5px 10px;border:1px dashed #F59E0B;border-radius:8px;background:#FFFBEB;}
    .ls-bar[hidden]{display:none;}
    .ls-bar b{color:#92400E;} .ls-item{display:inline-flex;align-items:center;gap:6px;color:var(--ink);}
    .ls-bar .btn{padding:2px 8px;font-size:11px;flex:0 0 auto;color:var(--danger);border-color:#FECACA;}`;

  function activityPredecessors(text){
    if(!text?.trim()) return [];
    return text.split(',').map(part=>{
      const match = /^([^:,]+?)(?:\s*:\s*(FS|SS|FF|SF)(?:([+-]\d+)d?)?)?$/i.exec(part.trim());
      const code = match?.[1].trim();
      const lag = Number(match?.[3] || 0);
      if(!code || !Number.isSafeInteger(lag)) throw new Error('รูปแบบ Predecessor ไม่ถูกต้อง: ' + part);
      return {code, type:match[2]?.toUpperCase() || 'FS', lag};
    });
  }

  function activityGraph(rows){
    const uidByCode = new Map(rows.map((row,index)=>[row.task_code,index + 1]));
    const successors = rows.map(()=>[]);
    const links = rows.map((row,i)=>activityPredecessors(row.predecessors).map(({code,type,lag})=>{
      const uid = uidByCode.get(code);
      if(!uid) throw new Error(`${row.task_code}: ไม่พบ Predecessor ${code}`);
      successors[uid - 1].push(i);
      return {uid,type,lag,code};
    }));
    const remaining = links.map(preds=>preds.length);
    const ready = remaining.flatMap((count,i)=>count ? [] : [i]);
    for(let i=0;i<ready.length;i++){
      for(const next of successors[ready[i]]) if(--remaining[next] === 0) ready.push(next);
    }
    if(ready.length !== rows.length) throw new Error('พบ Predecessors เชื่อมโยงเป็นวงวน');
    return {links, order:ready};
  }

  function activityNetwork(rows){
    return activityGraph(rows).links;
  }

  const activityConstraint = row=>{
    const type = Number(row.constraint_type) || 0;
    return {type, date:hasConstraintDate(type) && isIsoDate(row.constraint_date) ? row.constraint_date : null};
  };

  function activityDatePoints(cal){
    return row=>{
      if(!isIsoDate(row.start) || !isIsoDate(row.end) || row.end < row.start){
        throw new Error(`${row.task_code}: ต้องระบุ Start และ Finish เพื่อคำนวณการเลื่อนวัน`);
      }
      const first = toDayNum(row.start), last = toDayNum(row.end);
      if(!cal.contains(first) || !cal.contains(last)) throw new Error(`${row.task_code}: วันที่อยู่นอกช่วงปฏิทิน`);
      const start = cal.index(row.is_milestone ? last : first);
      const duration = row.is_milestone ? 0 : Math.max(1,cal.workdaysBetween(first,last));
      return {start,duration,finish:row.is_milestone ? start : cal.index(last + 1)};
    };
  }

  function activityScheduleContext(before, rows, calendar){
    const {links,order} = activityGraph(rows);
    const original = new Map(before.map(row=>[row.task_code,row]));
    const edited = rows.map(row=>{
      const old = original.get(row.task_code);
      if(!old) return true;
      const a = activityConstraint(old), b = activityConstraint(row);
      return old.start !== row.start || old.end !== row.end || (old.predecessors ?? '') !== (row.predecessors ?? '')
        || a.type !== b.type || a.date !== b.date;
    });
    const anchor = rows.map(row=>row.start).filter(isIsoDate).sort()[0];
    const cal = anchor && edited.some(Boolean) ? makeCalendar(calendar,anchor) : null;
    return {links,order,original,edited,cal,datePoints:cal && activityDatePoints(cal)};
  }

  // Start index the constraint demands: {min} pushes later (SNET/FNET), {fixed} pins the date (MSO/MFO).
  function constraintStart(row, cal, duration){
    const {type,date} = activityConstraint(row);
    if(!date) return null;
    const day = toDayNum(date);
    if(!cal.contains(day)) throw new Error(`${row.task_code}: วันที่ Constraint อยู่นอกช่วงปฏิทิน`);
    const atStart = cal.index(day);
    const atFinish = duration ? cal.index(day + 1) - duration : atStart;
    if(type === 4) return {min:atStart};
    if(type === 6) return {min:atFinish};
    if(type === 2) return {fixed:atStart};
    if(type === 3) return {fixed:atFinish};
    return null;
  }

  function activityDateShifts(before, rows, calendar){
    const {links,order,original,edited,cal,datePoints} = activityScheduleContext(before,rows,calendar);
    const shifted = new Map();
    if(!cal) return shifted;
    for(const i of order){
      const row = rows[i], preds = links[i];
      const hasConstraint = !!activityConstraint(row).date;
      if((!preds.length && !hasConstraint) || (!edited[i] && !preds.some(({uid,type})=>{
        const predecessor = rows[uid - 1];
        const result = shifted.get(predecessor.task_code) || predecessor;
        const old = original.get(predecessor.task_code);
        const key = predecessor.is_milestone || type[0] === 'F' ? 'end' : 'start';
        return result[key] > (old?.[key] || '');
      }))) continue;
      const current = datePoints(row);
      let earliest = current.start;
      let snapToWorkday = false;
      for(const {uid,type,lag} of preds){
        const predecessor = rows[uid - 1];
        const source = datePoints({...predecessor,...shifted.get(predecessor.task_code)});
        const required = linkedStart(type,lag,source.start,source.finish,current.duration);
        earliest = Math.max(earliest,required);
        if(required === current.start){
          const atFinish = type[1] === 'F';
          const minimumDay = cal.dayAt(required + (atFinish ? Math.max(0,current.duration - 1) : 0));
          const actualDay = toDayNum(atFinish || row.is_milestone ? row.end : row.start);
          if(actualDay < minimumDay) snapToWorkday = true;
        }
      }
      const constraint = constraintStart(row,cal,current.duration);
      if(constraint?.min !== undefined) earliest = Math.max(earliest,constraint.min);
      if(constraint?.fixed !== undefined) earliest = constraint.fixed;
      if(earliest === current.start && !snapToWorkday) continue;
      shiftTo(row,earliest,current.duration);
    }
    function shiftTo(row,start,duration){
      const endIndex = start + Math.max(0,duration - 1);
      const startDay = cal.dayAt(start), endDay = cal.dayAt(endIndex);
      if(cal.index(startDay) !== start || cal.index(endDay) !== endIndex){
        throw new Error(`${row.task_code}: วันที่หลังปรับอยู่นอกช่วงปฏิทิน`);
      }
      shifted.set(row.task_code,{start:toIso(startDay),end:toIso(endDay)});
    }

    // As late as possible: after the forward pass, push each affected ALAP task to the latest start its
    // successors allow (or the project finish when it has none), never earlier than its predecessors permit.
    const alap = order.filter(i=>activityConstraint(rows[i]).type === 1);
    if(!alap.length) return shifted;
    const points = i=>datePoints({...rows[i],...shifted.get(rows[i].task_code)});
    const successors = rows.map(()=>[]);
    links.forEach((preds,j)=>preds.forEach(({uid,type,lag})=>successors[uid - 1].push({j,type,lag})));
    const touched = i=>edited[i] || shifted.has(rows[i].task_code);
    let projectEnd = -Infinity;
    rows.forEach((row,i)=>{
      if(!isIsoDate(row.start) || !isIsoDate(row.end) || row.end < row.start) return;
      let p;
      try{ p = points(i); }catch{ return; }
      projectEnd = Math.max(projectEnd,p.duration ? p.finish : p.start + 1);
    });
    for(const i of alap.reverse()){
      if(!touched(i) && !links[i].some(({uid})=>touched(uid - 1)) && !successors[i].some(({j})=>touched(j))) continue;
      const current = points(i), d = current.duration;
      let latest = projectEnd - Math.max(1,d);
      for(const {j,type,lag} of successors[i]){
        const next = points(j);
        latest = Math.min(latest,next.start - lag + (type[1] === 'F' ? next.duration : 0) - (type[0] === 'F' ? d : 0));
      }
      let earliest = -Infinity;
      for(const {uid,type,lag} of links[i]){
        const source = points(uid - 1);
        earliest = Math.max(earliest,linkedStart(type,lag,source.start,source.finish,d));
      }
      const target = Math.max(latest,earliest);
      if(target !== current.start) shiftTo(rows[i],target,d);
    }
    return shifted;
  }

  // When dates are kept, rewrite only the violated links of the edit with a negative
  // workday lag (e.g. A:FS-3d) so the relationship matches the current dates.
  function activityLagAdjustments(before, rows, calendar){
    const {links,edited,cal,datePoints} = activityScheduleContext(before,rows,calendar);
    const result = new Map();
    if(!cal) return result;
    rows.forEach((row,i)=>{
      const preds = links[i];
      if(!preds.length || (!edited[i] && !preds.some(({uid})=>edited[uid - 1]))) return;
      const current = datePoints(row);
      const parts = row.predecessors.split(',');
      let changed = false;
      preds.forEach(({uid,type,lag,code},k)=>{
        if(!edited[i] && !edited[uid - 1]) return;
        const source = datePoints(rows[uid - 1]);
        const required = linkedStart(type,lag,source.start,source.finish,current.duration);
        if(required <= current.start) return;
        const next = lag - (required - current.start);
        parts[k] = parts[k].match(/^\s*/)[0] + code + ':' + type + (next ? (next > 0 ? '+' : '') + next + 'd' : '');
        changed = true;
      });
      if(changed) result.set(row.task_code,parts.join(','));
    });
    return result;
  }

  function activityTotalFloat(rows, calendar){
    const links = activityNetwork(rows);
    if(!links.some(preds=>preds.length)) return new Map();
    const linked = new Set(links.flatMap((preds,i)=>preds.length ? [i, ...preds.map(p=>p.uid - 1)] : []));
    const start = rows.map(row=>row.start).filter(isIsoDate).sort()[0];
    const cal = start ? makeCalendar(calendar,start) : null;
    const tasks = rows.flatMap((row,i)=>{
      if(!isIsoDate(row.start) || !isIsoDate(row.end) || row.end < row.start){
        if(linked.has(i)) throw new Error(`${row.task_code}: ต้องระบุ Start และ Finish เพื่อคำนวณ Float`);
        return [];
      }
      const dur = row.is_milestone ? 0 : Math.max(1,cal.workdaysBetween(toDayNum(row.start),toDayNum(row.end)));
      const constraint = activityConstraint(row);
      return [{uid:i + 1, level:1, dur, preds:links[i], ctype:constraint.type, cdate:constraint.date}];
    });
    const info = schedule({start, calendar, tasks});
    if(info.loop) throw new Error('ไม่สามารถคำนวณ Float จาก Predecessors ชุดนี้ได้');
    return new Map(tasks.map(task=>[rows[task.uid - 1].task_code,task.float]));
  }

  const core = {parseMsProjectXml, schedule, networkDiagram, layoutNetwork, makeCalendar, parsePreds, formatPred, toMsProjectXml, toDayNum, toIso, isIsoDate, LINK_TYPES, printDocument, renderLocalStore, LOCAL_STORE_CSS, activityPredecessors, activityNetwork, activityTotalFloat, activityDateShifts, activityLagAdjustments, CONSTRAINTS, hasConstraintDate};

  // ===================================================================================
  // UI: editable Gantt (task table + time-scaled chart).
  // ===================================================================================
  const STORAGE_TABLE = 'ms_project_schedules';
  const SCHEDULE_ID = 'main';
  const DRAFT_KEY = 'srh_msp_gantt_draft';
  const COLS_KEY = 'srh_msp_gantt_cols';
  const ROW_H = 30;
  const HEAD_H = 50;
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const SCALES = {day:30, week:9, month:3, quarter:1.1};

  function injectStyles(){
    if(typeof document === 'undefined' || document.getElementById('msgStyles')) return;
    const style = document.createElement('style');
    style.id = 'msgStyles';
    style.textContent = `
      .msg-root{outline:none;}
      .msg-toolbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px;}
      .msg-toolbar .btn{padding:6px 10px;font-size:12px;}
      .msg-toolbar .sep{width:1px;height:24px;background:var(--line);margin:0 2px;}
      .msg-toolbar .btn-ghost.on{background:var(--charcoal);border-color:var(--charcoal);color:#fff;}
      .msg-info{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font-size:12px;color:var(--muted);margin-bottom:8px;}
      .msg-info b{color:var(--charcoal);}
      .msg-dirty{color:#B45309;font-weight:700;}
      .msg-split{display:flex;height:calc(100vh - 300px);min-height:420px;border:1px solid var(--line);border-radius:8px;background:#fff;overflow:hidden;}
      .msg-left{flex:0 0 auto;overflow:auto;}
      .msg-splitter{flex:0 0 5px;cursor:col-resize;background:var(--line);}
      .msg-splitter:hover{background:var(--progress);}
      .msg-right{flex:1 1 auto;overflow:auto;position:relative;}
      .msg-table{border-collapse:separate;border-spacing:0;table-layout:fixed;font-size:12px;}
      .msg-table th{position:sticky;top:0;z-index:3;height:${HEAD_H}px;background:#EEF2F7;border-bottom:1px solid var(--line);border-right:1px solid var(--line);font-size:11px;font-weight:800;color:var(--charcoal);text-align:left;padding:3px 6px;white-space:nowrap;vertical-align:top;overflow:hidden;}
      .msg-th-lbl{height:18px;line-height:18px;overflow:hidden;text-overflow:ellipsis;cursor:pointer;user-select:none;}
      .msg-th-lbl:hover{color:var(--progress);}
      .msg-table th.sorted{background:#E0E9FF;}
      .msg-table th.sorted .msg-th-lbl{color:var(--progress);}
      .msg-table th input.msg-filter{display:block;width:100%;height:21px;margin-top:2px;font:inherit;font-size:10.5px;font-weight:500;border:1px solid #D5DCE5;border-radius:4px;padding:0 4px;background:#fff;box-sizing:border-box;}
      .msg-table th input.msg-filter:focus{outline:none;border-color:var(--progress);}
      .msg-table th input.msg-filter.on{border-color:#F59E0B;background:#FFFBEB;font-weight:700;}
      .msg-col-rs{position:absolute;top:0;right:0;width:6px;height:100%;cursor:col-resize;z-index:4;}
      .msg-col-rs:hover,.msg-col-rs.drag{background:var(--progress);opacity:.5;}
      .msg-table td{height:${ROW_H}px;max-height:${ROW_H}px;border-bottom:1px solid #EEF1F4;border-right:1px solid #EEF1F4;padding:0 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:default;}
      .msg-table td.num{text-align:right;font-family:var(--mono);font-size:11px;}
      .msg-table td.rowno{color:var(--muted);background:#F8FAFC;text-align:center;}
      .msg-table td.editable:hover{background:#F1F5FF;}
      .msg-table tr.sum td{font-weight:700;color:var(--charcoal);}
      .msg-table tr.sel td{background:#DBEAFE !important;}
      .msg-table tr.crit td.name{color:#B91C1C;}
      .msg-table td input,.msg-table td select{width:100%;height:24px;font:inherit;border:1.5px solid var(--progress);border-radius:4px;padding:0 4px;}
      .msg-fold{display:inline-block;width:14px;cursor:pointer;color:var(--muted);user-select:none;}
      .msg-ms-ic{color:#7C3AED;}
      .msg-chart{position:relative;}
      .msg-head{position:sticky;top:0;z-index:4;height:${HEAD_H}px;background:#EEF2F7;border-bottom:1px solid var(--line);}
      .msg-head-row{position:relative;height:25px;overflow:hidden;}
      .msg-head-row + .msg-head-row{border-top:1px solid #DDE3EA;background:#F7F9FB;}
      .msg-head-cell{position:absolute;top:0;bottom:0;border-left:1px solid #CBD5E1;padding:5px 0 0 4px;font-size:10px;font-weight:700;color:var(--charcoal);white-space:nowrap;overflow:hidden;}
      .msg-head-row + .msg-head-row .msg-head-cell{font-weight:600;color:var(--muted);border-left-color:#E1E5EC;}
      .msg-body{position:relative;}
      .msg-row-bg{position:absolute;left:0;right:0;height:${ROW_H}px;border-bottom:1px solid #F1F3F6;}
      .msg-row-bg.sel{background:#EFF6FF;}
      .msg-nonwork{position:absolute;top:0;bottom:0;background:repeating-linear-gradient(135deg,#F3F4F6 0 4px,#E9EBEF 4px 6px);}
      .msg-today{position:absolute;top:0;bottom:0;width:0;border-left:2px dashed #DC2626;z-index:2;pointer-events:none;}
      .msg-bar{position:absolute;height:16px;border-radius:3px;background:#3B82F6;border:1px solid #1D4ED8;z-index:3;cursor:grab;box-sizing:border-box;}
      .msg-bar.crit{background:#EF4444;border-color:#B91C1C;}
      .msg-bar .pg{position:absolute;left:0;top:5px;height:4px;background:rgba(0,0,0,.45);border-radius:2px;pointer-events:none;}
      .msg-bar .rs{position:absolute;right:-3px;top:0;bottom:0;width:8px;cursor:ew-resize;}
      .msg-dot{position:absolute;top:3px;width:9px;height:9px;border-radius:50%;background:#fff;border:2px solid #1D4ED8;display:none;cursor:crosshair;z-index:5;box-sizing:border-box;}
      .msg-bar:hover .msg-dot,.msg-ms:hover .msg-dot{display:block;}
      .msg-dot.s{left:-12px;} .msg-dot.f{right:-12px;}
      .msg-ms{position:absolute;width:14px;height:14px;z-index:3;cursor:grab;}
      .msg-ms::before{content:"";position:absolute;inset:1px;background:#7C3AED;border:1px solid #5B21B6;transform:rotate(45deg);}
      .msg-ms.crit::before{background:#DC2626;border-color:#991B1B;}
      .msg-ms .msg-dot{top:2px;} .msg-ms .msg-dot.s{left:-13px;} .msg-ms .msg-dot.f{right:-13px;}
      .msg-sum{position:absolute;height:7px;background:#1E2A3E;z-index:3;cursor:pointer;}
      .msg-sum::before,.msg-sum::after{content:"";position:absolute;top:6px;border-style:solid;border-width:6px 5px 0 5px;border-color:#1E2A3E transparent transparent transparent;}
      .msg-sum::before{left:-1px;} .msg-sum::after{right:-1px;}
      .msg-sum.crit{background:#991B1B;} .msg-sum.crit::before,.msg-sum.crit::after{border-top-color:#991B1B;}
      .msg-base{position:absolute;height:4px;background:#9CA3AF;border-radius:2px;z-index:2;pointer-events:none;}
      .msg-label{position:absolute;font-size:10.5px;color:var(--ink);white-space:nowrap;z-index:2;pointer-events:none;}
      .msg-links{position:absolute;left:0;top:0;z-index:2;overflow:visible;pointer-events:none;}
      .msg-links path.hit{pointer-events:stroke;cursor:pointer;}
      .msg-links path.ln{fill:none;stroke:#64748B;stroke-width:1.3;}
      .msg-links path.ln.crit{stroke:#DC2626;}
      .msg-links path.hit:hover + path.ln{stroke:#2563EB;stroke-width:2.2;}
      .msg-sel-bar{box-shadow:0 0 0 2px #F59E0B;}
      .msg-tip{position:fixed;z-index:9999;padding:4px 8px;background:#1E2A3E;color:#fff;font-size:11px;border-radius:4px;pointer-events:none;white-space:nowrap;}
      .msg-pop{position:fixed;z-index:9998;background:#fff;border:1px solid var(--line);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.18);padding:12px;font-size:12px;display:flex;flex-direction:column;gap:8px;min-width:230px;}
      .msg-pop label{display:flex;justify-content:space-between;align-items:center;gap:8px;}
      .msg-pop select,.msg-pop input{font:inherit;padding:4px 6px;border:1px solid var(--line);border-radius:5px;width:130px;}
      .msg-pop .row{display:flex;gap:6px;justify-content:flex-end;}
      .msg-pop .btn{padding:6px 10px;font-size:12px;flex:0 0 auto;}
      .msg-help{margin-top:8px;font-size:11px;color:var(--muted);line-height:1.6;}
      ${LOCAL_STORE_CSS}
      .msg-modal-bg{position:fixed;inset:0;z-index:9990;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:16px;}
      .msg-modal{background:#fff;border-radius:10px;box-shadow:0 20px 50px rgba(0,0,0,.3);padding:16px 18px;width:min(680px,100%);max-height:calc(100vh - 32px);overflow:auto;font-size:12.5px;display:flex;flex-direction:column;gap:8px;color:var(--ink);}
      .msg-modal h3{margin:0 0 2px;font-size:16px;color:var(--charcoal);}
      .msg-modal .row{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
      .msg-modal .sec{font-weight:800;color:var(--charcoal);margin-top:4px;}
      .msg-modal input[type=text],.msg-modal input[type=date]{font:inherit;padding:4px 6px;border:1px solid var(--line);border-radius:5px;}
      .msg-modal .btn{padding:5px 10px;font-size:12px;flex:0 0 auto;}
      .msg-modal label.day{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border:1px solid var(--line);border-radius:6px;cursor:pointer;font-weight:700;}
      .msg-modal label.day.on{background:#DBEAFE;border-color:#93C5FD;color:#1D4ED8;}
      .msg-modal .hol-wrap{max-height:240px;overflow:auto;border:1px solid var(--line);border-radius:6px;}
      .msg-modal table{width:100%;border-collapse:collapse;} .msg-modal th{position:sticky;top:0;background:#EEF2F7;text-align:left;padding:5px 6px;font-size:11px;}
      .msg-modal td{padding:3px 6px;border-top:1px solid #EEF1F4;} .msg-modal td input[type=text]{width:100%;}
      .msg-modal tr.bad input[type=date]{border-color:var(--danger);background:#FEF2F2;}
      .msg-modal .btn.del{color:var(--danger);border-color:#FECACA;padding:3px 7px;}
      .msg-modal .pv{padding:7px 10px;background:#F8FAFC;border:1px solid var(--line);border-radius:6px;}
      .msg-modal .note{font-size:11px;color:var(--muted);line-height:1.5;}
      .msg-network-modal{width:min(1500px,100%);height:min(900px,100%);gap:10px;}
      .msg-network-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}
      .msg-network-note{font-size:11px;line-height:1.5;color:#475569;}
      .msg-network-warning{padding:8px;border:1px solid #FCA5A5;border-radius:6px;background:#FEF2F2;color:#991B1B;}
      .msg-network-scroll{flex:1;min-height:180px;overflow:auto;border:1px solid var(--line);border-radius:8px;background:#F8FAFC;}
      .msg-network-stage{position:relative;transform-origin:top left;}
      .msg-network-stage svg{position:absolute;inset:0;overflow:visible;pointer-events:none;}
      .msg-network-node{position:absolute;display:flex;flex-direction:column;width:200px;height:112px;background:#fff;border:1px solid #CBD5E1;border-radius:5px;box-shadow:0 2px 6px #0002;overflow:hidden;font-size:10px;}
      .msg-network-node.critical{border:3px solid #DC2626;}
      .msg-network-node.near{border:2px solid #F59E0B;}
      .msg-network-metrics{display:grid;flex:0 0 30px;grid-template-columns:repeat(3,1fr);height:30px;text-align:center;background:#2563EB;color:#fff;}
      .msg-network-metrics.late{background:#0F766E;}
      .msg-network-metrics span{display:flex;flex-direction:column;justify-content:center;border-right:1px solid #ffffff44;font-weight:700;}
      .msg-network-metrics small{font-size:8px;font-weight:400;}
      .msg-network-name{flex:1;min-height:0;padding:3px 5px;text-align:center;overflow:hidden;line-height:1.3;}
      .msg-network-name b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .msg-help kbd{font-family:var(--mono);font-size:10px;padding:1px 4px;border:1px solid var(--line);border-radius:3px;background:#F8FAFC;}
      .msg-props{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center;min-height:42px;font-size:12px;margin-bottom:8px;padding:5px 10px;border:1px solid var(--line);border-radius:8px;background:#F8FAFC;white-space:nowrap;}
      .msg-props > b{overflow:hidden;text-overflow:ellipsis;max-width:280px;}
      .msg-props label{display:flex;align-items:center;gap:6px;color:var(--muted);}
      .msg-props input,.msg-props select{font:inherit;padding:4px 6px;border:1px solid var(--line);border-radius:5px;}
    `;
    document.head.appendChild(style);
  }

  const fmtWeight = value => String(Math.round(value * 100) / 100);

  const COLUMNS = [
    {key:'row', label:'#', width:38},
    {key:'wbs', label:'WBS', width:58},
    {key:'name', label:'Task Name', width:300},
    {key:'dur', label:'Duration', width:72},
    {key:'start', label:'Start', width:108},
    {key:'finish', label:'Finish', width:92},
    {key:'preds', label:'Predecessors', width:110},
    {key:'pct', label:'% Done', width:62},
    {key:'weight', label:'Weight %', width:70},
    {key:'float', label:'Float', width:56}
  ];

  function render(container, context){
    injectStyles();
    const esc = context.escapeHtml;
    const toast = (message, isError) => context.showToast ? context.showToast(message, isError) : null;
    const endpoint = context.url + '/rest/v1/' + STORAGE_TABLE;
    const userName = () => { const user = typeof context.getUser === 'function' ? context.getUser() : null; return user ? (user.full_name || user.username || '') : ''; };

    let model = null;
    let info = null;            // result of schedule()
    let dirty = false;
    let serverAvailable = true;
    let lastSaved = null;
    let selected = new Set();
    let anchorUid = null;
    let ppd = SCALES.week;
    let showCritical = true;
    let showBaseline = true;
    let colWidths = {};
    try{ colWidths = JSON.parse(localStorage.getItem(COLS_KEY) || '{}') || {}; }catch(e){}
    const widthOf = column => Math.max(30, Number(colWidths[column.key]) || column.width);
    const tableWidth = () => COLUMNS.reduce((sum, c)=>sum + widthOf(c), 0);
    let filters = {};
    let sortState = null; // {key, dir: 1 | -1}
    let leftWidth = tableWidth();
    let undoStack = [], redoStack = [];
    let editing = null;
    let destroyed = false;
    let rootRef = null;

    const snapshot = () => JSON.stringify(model);
    function pushUndo(){
      undoStack.push(snapshot());
      if(undoStack.length > 100) undoStack.shift();
      redoStack = [];
    }
    function markDirty(){
      dirty = true;
      try{ localStorage.setItem(DRAFT_KEY, JSON.stringify({savedAt:new Date().toISOString(), model})); }catch(e){}
    }
    function commit(mutator){
      const before = snapshot();
      try{ mutator(); }catch(error){ model = JSON.parse(before); info = schedule(model); toast(error.message, true); draw(); return false; }
      const result = schedule(model);
      if(result.loop){
        model = JSON.parse(before);
        info = schedule(model);
        toast('ไม่สามารถทำได้: การเชื่อมโยงนี้ทำให้เกิดวงวน (loop)', true);
        draw();
        return false;
      }
      undoStack.push(before);
      if(undoStack.length > 100) undoStack.shift();
      redoStack = [];
      info = result;
      markDirty();
      draw();
      return true;
    }
    function undo(){
      if(!undoStack.length) return;
      redoStack.push(snapshot());
      model = JSON.parse(undoStack.pop());
      info = schedule(model); markDirty(); draw();
    }
    function redo(){
      if(!redoStack.length) return;
      undoStack.push(snapshot());
      model = JSON.parse(redoStack.pop());
      info = schedule(model); markDirty(); draw();
    }

    // ---------- data loading / saving ----------
    async function loadServer(){
      try{
        const response = await fetch(endpoint + '?id=eq.' + SCHEDULE_ID + '&select=*', {headers:context.headers});
        if(!response.ok) throw new Error(String(response.status));
        const rows = await response.json();
        serverAvailable = true;
        return rows[0] || null;
      }catch(error){
        serverAvailable = false;
        return null;
      }
    }
    async function save(){
      if(!model) return;
      const record = {id:SCHEDULE_ID, project_name:model.name, source_file:model.sourceFile || null, data:model, updated_at:new Date().toISOString(), updated_by:userName() || null};
      const button = container.querySelector('#msgSave');
      if(button){ button.disabled = true; button.textContent = 'กำลังบันทึก...'; }
      try{
        const response = await fetch(endpoint + '?on_conflict=id', {method:'POST', headers:{...context.headers, 'Prefer':'resolution=merge-duplicates,return=minimal'}, body:JSON.stringify(record)});
        if(!response.ok) throw new Error(await response.text());
        serverAvailable = true;
        dirty = false;
        lastSaved = record.updated_at;
        try{ localStorage.removeItem(DRAFT_KEY); }catch(e){}
        toast('บันทึกแผนงานแล้ว');
      }catch(error){
        serverAvailable = false;
        toast('บันทึกขึ้น Supabase ไม่สำเร็จ (เก็บฉบับร่างไว้ในเครื่องแล้ว): ' + String(error.message).slice(0,160), true);
      }
      draw();
    }
    function loadModel(next, options){
      model = next;
      info = schedule(model);
      if(info.loop) toast('พบการเชื่อมโยงแบบวงวนในแผนงาน ตรวจสอบ Predecessors', true);
      selected = new Set(); undoStack = []; redoStack = [];
      if(options && options.dirty) markDirty(); else dirty = false;
      draw();
      requestAnimationFrame(fitToWidth);
    }
    function importXmlText(text, fileName){
      const parsed = parseMsProjectXml(text);
      parsed.sourceFile = fileName || '';
      parsed.importedAt = new Date().toISOString();
      // Keep the imported dates as the baseline when the file has none, to compare edits against the original plan.
      if(!parsed.tasks.some(task=>task.bStart)) parsed.tasks.forEach(task=>{ task.bStart = task.start; task.bFinish = task.finish; });
      // MS Project XML has no Weight %; keep the weights already entered for tasks with the same UID.
      const keptWeights = new Map(model ? model.tasks.filter(task=>Number(task.weight) > 0).map(task=>[task.uid, task.weight]) : []);
      let kept = 0;
      parsed.tasks.forEach(task=>{ if(keptWeights.has(task.uid)){ task.weight = keptWeights.get(task.uid); kept++; } });
      loadModel(parsed, {dirty:true});
      toast('นำเข้า ' + parsed.tasks.length + ' tasks จาก ' + (fileName || 'MS Project XML') + ' แล้ว' + (kept ? ' (คง Weight % เดิมไว้ ' + kept + ' tasks ตาม UID)' : '') + ' — กด "บันทึก" เพื่อเก็บขึ้นระบบ');
    }
    async function loadSampleFile(){
      try{
        const response = await fetch(encodeURI(context.defaultFile || 'Work schedule_041226.xml'));
        if(!response.ok) throw new Error(String(response.status));
        importXmlText(await response.text(), context.defaultFile || 'Work schedule_041226.xml');
      }catch(error){
        toast('เปิดไฟล์อัตโนมัติไม่ได้ (เปิดเว็บแบบ file://) — กรุณากด "นำเข้า MS Project XML" แล้วเลือกไฟล์', true);
      }
    }

    // ---------- helpers ----------
    // Plain text of a column as shown in the table, used by the header filters.
    function cellText(task, key, rowOf){
      switch(key){
        case 'wbs': return task.wbs || '';
        case 'name': return task.name || '';
        case 'dur': return String(task.span);
        case 'start': return task.start || '';
        case 'finish': return task.finish || '';
        case 'preds': return (task.preds || []).map(link=>formatPred(link, rowOf)).filter(Boolean).join(', ');
        case 'pct': return String(Math.round(task.pct || 0));
        case 'weight': return String(task.summary ? (task.wsum || 0) : (Number(task.weight) > 0 ? Number(task.weight) : 0));
        case 'float': return String(task.float);
      }
      return '';
    }
    // Filter syntax: text = contains (case-insensitive); on number/date columns also >, <, >=, <=, = (e.g. ">0", "<=2027-06-30").
    function matchesFilter(text, filter){
      const op = /^(>=|<=|>|<|=)\s*(.+)$/.exec(filter);
      if(op){
        const rhs = op[2].trim();
        const bothNumbers = text !== '' && Number.isFinite(Number(text)) && Number.isFinite(Number(rhs));
        const a = bothNumbers ? Number(text) : text, b = bothNumbers ? Number(rhs) : rhs;
        return op[1] === '>' ? a > b : op[1] === '<' ? a < b : op[1] === '>=' ? a >= b : op[1] === '<=' ? a <= b : a == b;
      }
      return text.toLowerCase().includes(filter.toLowerCase());
    }
    const activeFilters = () => Object.entries(filters).map(([key, value])=>[key, String(value || '').trim()]).filter(([, value])=>value);
    // View-only sort (like MS Project "Keep outline structure"): siblings are sorted within their parent,
    // sub tasks stay under their summary. The task order itself (saved/exported) does not change.
    const NUMERIC_COLS = new Set(['dur','pct','weight','float']);
    function displayOrder(){
      const n = model.tasks.length;
      if(!sortState) return Array.from({length:n}, (_, i)=>i);
      const rowOf = rowOfUid();
      const {key, dir} = sortState;
      const roots = [], kids = Array.from({length:n}, ()=>[]), stack = [];
      model.tasks.forEach((task, i)=>{
        while(stack.length && model.tasks[stack[stack.length - 1]].level >= task.level) stack.pop();
        (stack.length ? kids[stack[stack.length - 1]] : roots).push(i);
        stack.push(i);
      });
      const value = i => cellText(model.tasks[i], key, rowOf);
      const compare = (a, b)=>{
        const va = value(a), vb = value(b);
        if(va === '' || vb === '') return va === vb ? a - b : va === '' ? 1 : -1; // blanks last
        const result = NUMERIC_COLS.has(key) ? Number(va) - Number(vb) : va.localeCompare(vb, 'th', {numeric:true, sensitivity:'base'});
        return (result * dir) || (a - b);
      };
      const out = [];
      const walk = list => list.slice().sort(compare).forEach(i=>{ out.push(i); walk(kids[i]); });
      walk(roots);
      return out;
    }
    const visibleRows = () => {
      if(!model) return [];
      const order = displayOrder();
      const active = activeFilters();
      if(active.length){
        // Matching tasks plus their summary ancestors (for context); collapse is ignored while filtering.
        const rowOf = rowOfUid();
        const keep = new Set();
        const stack = [];
        order.forEach(index=>{
          const task = model.tasks[index];
          while(stack.length && model.tasks[stack[stack.length - 1]].level >= task.level) stack.pop();
          if(active.every(([key, value])=>matchesFilter(cellText(task, key, rowOf), value))){ keep.add(index); stack.forEach(i=>keep.add(i)); }
          stack.push(index);
        });
        return order.filter(index=>keep.has(index));
      }
      const out = [];
      let hideBelow = Infinity;
      order.forEach(index=>{
        const task = model.tasks[index];
        if(task.level > hideBelow) return;
        hideBelow = Infinity;
        out.push(index);
        if(task.summary && task.collapsed) hideBelow = task.level;
      });
      return out;
    };
    const rowOfUid = () => { const map = new Map(); model.tasks.forEach((task, index)=>map.set(task.uid, index + 1)); return uid => map.get(uid); };
    const taskIndex = uid => model.tasks.findIndex(task=>task.uid === uid);
    const descendantsEnd = index => { let end = index + 1; while(end < model.tasks.length && model.tasks[end].level > model.tasks[index].level) end++; return end; };
    const nextUid = () => model.tasks.reduce((max, task)=>Math.max(max, task.uid), 0) + 1;
    function chartRange(){
      const starts = model.tasks.map(t=>t.start).concat(model.tasks.map(t=>t.bStart).filter(Boolean)).sort();
      const finishes = model.tasks.map(t=>t.finish).concat(model.tasks.map(t=>t.bFinish).filter(Boolean)).sort();
      const from = toDayNum(starts[0] || model.start) - 7;
      const to = Math.max(toDayNum(finishes[finishes.length - 1] || model.start) + 21, from + 60);
      return {from, to};
    }
    function fitToWidth(){
      const right = container.querySelector('.msg-right');
      if(!right || !model) return;
      const {from, to} = chartRange();
      ppd = Math.max(0.6, Math.min(60, (right.clientWidth - 20) / (to - from)));
      draw();
    }
    function zoom(factor, anchorClientX){
      const right = container.querySelector('.msg-right');
      const {from} = chartRange();
      const rect = right.getBoundingClientRect();
      const x = anchorClientX == null ? right.clientWidth / 2 : anchorClientX - rect.left;
      const day = (right.scrollLeft + x) / ppd + from;
      ppd = Math.max(0.6, Math.min(60, ppd * factor));
      draw();
      right.scrollLeft = (day - from) * ppd - x;
    }

    // ---------- rendering ----------
    function headerRows(from, to){
      const unit = ppd >= 18 ? 'day' : ppd >= 5 ? 'week' : ppd >= 1.8 ? 'month' : 'quarter';
      const segments = (keyOf, labelOf) => {
        const out = [];
        for(let day = from; day <= to; day++){
          const key = keyOf(day);
          if(!out.length || out[out.length - 1].key !== key) out.push({key, from:day, to:day, label:labelOf(day)});
          else out[out.length - 1].to = day;
        }
        return out;
      };
      const d = day => new Date(day * DAY_MS);
      const monthKey = day => d(day).toISOString().slice(0,7);
      const monthLabel = day => MONTHS[d(day).getUTCMonth()] + ' ' + d(day).getUTCFullYear();
      const yearKey = day => String(d(day).getUTCFullYear());
      const weekKey = day => String(day - ((weekdayOf(day) + 6) % 7));
      const quarterKey = day => yearKey(day) + 'Q' + Math.floor(d(day).getUTCMonth() / 3);
      if(unit === 'day') return [segments(monthKey, monthLabel), segments(day=>String(day), day=>String(d(day).getUTCDate()))];
      if(unit === 'week') return [segments(monthKey, monthLabel), segments(weekKey, day=>String(d(day).getUTCDate()))];
      if(unit === 'month') return [segments(yearKey, yearKey), segments(monthKey, day=>MONTHS[d(day).getUTCMonth()])];
      return [segments(yearKey, yearKey), segments(quarterKey, day=>'Q' + (Math.floor(d(day).getUTCMonth() / 3) + 1))];
    }

    function geometry(){
      const {from, to} = chartRange();
      const rows = visibleRows();
      const rowPos = new Map(rows.map((index, r)=>[model.tasks[index].uid, r]));
      const x = iso => (toDayNum(iso) - from) * ppd;
      const bar = task => {
        const x1 = x(task.start);
        const x2 = task.milestone && !task.summary ? x1 : (toDayNum(task.finish) + 1 - from) * ppd;
        return {x1, x2};
      };
      return {from, to, rows, rowPos, x, bar, width:(to - from + 1) * ppd};
    }

    function linkPath(x1, y1, outDir, x2, y2, inDir){
      const a = x1 + outDir * 7;
      const b = x2 - inDir * 7;
      if(outDir === 1 && inDir === 1 && b >= a) return `M${x1},${y1} H${a} V${y2} H${x2}`;
      const midY = y2 > y1 ? y2 - ROW_H / 2 : y2 + ROW_H / 2;
      return `M${x1},${y1} H${a} V${midY} H${b} V${y2} H${x2}`;
    }

    function drawChart(){
      const right = container.querySelector('.msg-right');
      if(!right) return;
      const g = geometry();
      const today = context.todayISO ? context.todayISO() : toIso(Math.floor(Date.now() / DAY_MS));
      const bodyHeight = Math.max(g.rows.length * ROW_H, 1);
      let html = `<div class="msg-chart" style="width:${g.width}px;"><div class="msg-head">`;
      headerRows(g.from, g.to).forEach(row=>{
        html += '<div class="msg-head-row">' + row.map(seg=>`<div class="msg-head-cell" style="left:${(seg.from - g.from) * ppd}px;width:${(seg.to - seg.from + 1) * ppd}px;">${(seg.to - seg.from + 1) * ppd > 18 ? esc(seg.label) : ''}</div>`).join('') + '</div>';
      });
      html += `</div><div class="msg-body" style="height:${bodyHeight}px;">`;
      if(ppd >= 3 && info){
        for(let day = g.from; day <= g.to; day++) if(!info.calendar.isWork(day)) html += `<div class="msg-nonwork" style="left:${(day - g.from) * ppd}px;width:${ppd}px;"></div>`;
      }
      g.rows.forEach((index, r)=>{
        const task = model.tasks[index];
        html += `<div class="msg-row-bg ${selected.has(task.uid) ? 'sel' : ''}" style="top:${r * ROW_H}px;"></div>`;
      });
      const todayDay = toDayNum(today);
      if(todayDay >= g.from && todayDay <= g.to) html += `<div class="msg-today" style="left:${(todayDay - g.from) * ppd}px;" title="วันนี้ ${today}"></div>`;
      g.rows.forEach((index, r)=>{
        const task = model.tasks[index];
        const top = r * ROW_H;
        const {x1, x2} = g.bar(task);
        const crit = showCritical && task.critical ? 'crit' : '';
        const sel = selected.has(task.uid) ? 'msg-sel-bar' : '';
        const title = esc(`${task.wbs} ${task.name}\n${task.start} → ${task.finish} · ${task.span} วัน · Float ${task.float} วัน`);
        if(showBaseline && isIsoDate(task.bStart) && isIsoDate(task.bFinish)){
          const bx1 = (toDayNum(task.bStart) - g.from) * ppd;
          const bx2 = (toDayNum(task.bFinish) + 1 - g.from) * ppd;
          html += `<div class="msg-base" style="left:${bx1}px;width:${Math.max(3, bx2 - bx1)}px;top:${top + 24}px;"></div>`;
        }
        if(task.summary){
          html += `<div class="msg-sum ${crit} ${sel}" data-uid="${task.uid}" style="left:${x1}px;width:${Math.max(4, x2 - x1)}px;top:${top + 9}px;" title="${title}"></div>`;
        }else if(task.milestone){
          html += `<div class="msg-ms ${crit} ${sel}" data-uid="${task.uid}" data-bar="1" style="left:${x1 - 7}px;top:${top + 7}px;" title="${title}"><span class="msg-dot s" data-end="S"></span><span class="msg-dot f" data-end="F"></span></div>`;
        }else{
          html += `<div class="msg-bar ${crit} ${sel}" data-uid="${task.uid}" data-bar="1" style="left:${x1}px;width:${Math.max(3, x2 - x1)}px;top:${top + 7}px;" title="${title}"><div class="pg" style="width:${task.pct || 0}%;"></div><span class="rs"></span><span class="msg-dot s" data-end="S"></span><span class="msg-dot f" data-end="F"></span></div>`;
        }
        const labelX = (task.milestone && !task.summary ? x1 + 12 : x2 + 14);
        html += `<div class="msg-label" style="left:${labelX}px;top:${top + 8}px;">${esc(task.milestone && !task.summary ? task.name + ' ' + task.start.slice(5) : task.summary ? '' : task.name)}</div>`;
      });
      // Links
      let paths = '';
      model.tasks.forEach(task=>{
        const r2 = g.rowPos.get(task.uid);
        if(r2 === undefined) return;
        (task.preds || []).forEach(link=>{
          const pred = model.tasks[taskIndex(link.uid)];
          const r1 = g.rowPos.get(link.uid);
          if(!pred || r1 === undefined) return;
          const pb = g.bar(pred), sb = g.bar(task);
          const fromFinish = link.type === 'FS' || link.type === 'FF';
          const toStart = link.type === 'FS' || link.type === 'SS';
          const pm = pred.milestone && !pred.summary ? 7 : 0, sm = task.milestone && !task.summary ? 7 : 0;
          const x1 = fromFinish ? pb.x2 + pm : pb.x1 - pm;
          const x2 = toStart ? sb.x1 - sm : sb.x2 + sm;
          const d = linkPath(x1, r1 * ROW_H + ROW_H / 2, fromFinish ? 1 : -1, x2, r2 * ROW_H + ROW_H / 2, toStart ? 1 : -1);
          const crit = showCritical && pred.critical && task.critical ? 'crit' : '';
          paths += `<path class="hit" d="${d}" stroke="transparent" stroke-width="9" fill="none" data-from="${link.uid}" data-to="${task.uid}"></path><path class="ln ${crit}" d="${d}" marker-end="url(#msgArrow${crit ? 'C' : ''})"></path>`;
        });
      });
      html += `<svg class="msg-links" width="${g.width}" height="${bodyHeight}"><defs>
        <marker id="msgArrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#64748B"/></marker>
        <marker id="msgArrowC" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#DC2626"/></marker>
        </defs>${paths}<line id="msgTempLink" x1="0" y1="0" x2="0" y2="0" stroke="#2563EB" stroke-width="1.5" stroke-dasharray="4 3" style="display:none"/></svg>`;
      html += '</div></div>';
      const keepTop = right.scrollTop, keepLeft = right.scrollLeft;
      right.innerHTML = html;
      right.scrollTop = keepTop; right.scrollLeft = keepLeft;
    }

    function cellHtml(task, index, key, rowOf){
      const summary = task.summary;
      switch(key){
        case 'row': return `<td class="rowno">${index + 1}</td>`;
        case 'wbs': return `<td class="num" style="text-align:left;">${esc(task.wbs)}</td>`;
        case 'name': {
          const fold = summary ? `<span class="msg-fold" data-fold="${task.uid}">${task.collapsed ? '▸' : '▾'}</span>` : '<span class="msg-fold"></span>';
          const icon = !summary && task.milestone ? '<span class="msg-ms-ic">◆</span> ' : '';
          return `<td class="name editable" data-field="name" style="padding-left:${6 + (task.level - 1) * 16}px;" title="${esc(task.name)}">${fold}${icon}${esc(task.name)}</td>`;
        }
        case 'dur': return `<td class="num ${summary ? '' : 'editable'}" data-field="${summary ? '' : 'dur'}">${task.span} วัน</td>`;
        case 'start': return `<td class="num ${summary ? '' : 'editable'}" data-field="${summary ? '' : 'start'}" title="${task.ctype ? esc((CONSTRAINTS.find(c=>c.v === task.ctype) || {}).label + ' ' + (task.cdate || '')) : ''}">${task.ctype && !summary ? '📌 ' : ''}${task.start}</td>`;
        case 'finish': return `<td class="num ${summary || task.milestone ? '' : 'editable'}" data-field="${summary || task.milestone ? '' : 'finish'}">${task.finish}</td>`;
        case 'preds': return `<td class="num editable" data-field="preds" style="text-align:left;">${esc((task.preds || []).map(link=>formatPred(link, rowOf)).filter(Boolean).join(', '))}</td>`;
        case 'pct': return `<td class="num ${summary ? '' : 'editable'}" data-field="${summary ? '' : 'pct'}">${Math.round(task.pct || 0)}%</td>`;
        case 'weight': {
          const value = summary ? task.wsum : Number(task.weight) > 0 ? Number(task.weight) : 0;
          const text = value > 0 ? fmtWeight(value) + '%' : summary ? '' : '–';
          return `<td class="num ${summary ? '' : 'editable'}" data-field="${summary ? '' : 'weight'}" title="${summary ? 'ผลรวม Weight ของงานย่อย' : 'Weight % ของทั้งโครงการ (ดับเบิลคลิกเพื่อแก้)'}" style="${value > 0 ? '' : 'color:var(--muted);'}">${text}</td>`;
        }
        case 'float': return `<td class="num" style="${task.float < 0 ? 'color:#B91C1C;font-weight:700;' : ''}">${task.float}</td>`;
      }
      return '<td></td>';
    }

    function drawTable(){
      const left = container.querySelector('.msg-left');
      if(!left) return;
      const rowOf = rowOfUid();
      const rows = visibleRows();
      const html = `<table class="msg-table" style="width:${tableWidth()}px;"><colgroup>${COLUMNS.map(c=>`<col data-col="${c.key}" style="width:${widthOf(c)}px">`).join('')}</colgroup>
        <thead><tr>${COLUMNS.map(c=>{
          const sorted = sortState && sortState.key === c.key;
          const arrow = sorted ? (sortState.dir > 0 ? ' ▲' : ' ▼') : '';
          const tip = c.key === 'row' ? 'คลิกเพื่อกลับไปเรียงตามลำดับเดิม' : 'คลิกเพื่อเรียง น้อย→มาก / มาก→น้อย / ยกเลิก';
          return `<th data-col="${c.key}" class="${sorted ? 'sorted' : ''}"><div class="msg-th-lbl" data-sort="${c.key}" title="${esc(c.label)} — ${tip}">${c.label}${arrow}</div>${c.key === 'row' ? '' :
          `<input class="msg-filter ${filters[c.key] ? 'on' : ''}" data-filter="${c.key}" value="${esc(filters[c.key] || '')}" placeholder="กรอง" title="พิมพ์เพื่อกรอง (มีคำนี้) · คอลัมน์ตัวเลข/วันที่ใช้ >, <, >=, <=, = ได้ เช่น >0 หรือ <=2027-06-30">`}<span class="msg-col-rs" data-rs="${c.key}" title="ลากเพื่อปรับความกว้าง · ดับเบิลคลิกเพื่อคืนค่าเดิม"></span></th>`;
        }).join('')}</tr></thead>
        <tbody>${rows.map(index=>{
          const task = model.tasks[index];
          const cls = [task.summary ? 'sum' : '', selected.has(task.uid) ? 'sel' : '', showCritical && task.critical && !task.summary ? 'crit' : ''].join(' ');
          return `<tr class="${cls}" data-uid="${task.uid}">${COLUMNS.map(c=>cellHtml(task, index, c.key, rowOf)).join('')}</tr>`;
        }).join('')}</tbody></table>`;
      const keepTop = left.scrollTop, keepLeft = left.scrollLeft;
      left.innerHTML = html;
      left.scrollTop = keepTop; left.scrollLeft = keepLeft;
    }

    function drawProps(){
      const box = container.querySelector('#msgProps');
      if(!box) return;
      const task = selected.size === 1 ? model.tasks[taskIndex([...selected][0])] : null;
      if(!task || task.summary){
        box.innerHTML = `<span style="color:var(--muted);">${task ? esc(task.wbs + ' ' + task.name) + ' — Summary task: วันที่คำนวณจาก task ย่อย' : selected.size > 1 ? 'เลือก ' + selected.size + ' tasks — กด 🔗 Link เพื่อเชื่อมตามลำดับ (FS)' : 'เลือก task เพื่อดู/แก้ Constraint, Notes และ Baseline'}</span>`;
        return;
      }
      box.innerHTML = `<b style="color:var(--charcoal);">${esc(task.wbs + ' ' + task.name)}</b>
        <label>Constraint <select id="msgPropCtype">${CONSTRAINTS.map(c=>`<option value="${c.v}" ${c.v === (task.ctype || 0) ? 'selected' : ''}>${c.label}</option>`).join('')}</select></label>
        <label>วันที่ <input type="date" id="msgPropCdate" value="${esc(task.cdate || task.start)}" ${hasConstraintDate(task.ctype || 0) ? '' : 'disabled'}></label>
        <label title="แก้วันที่ Baseline ของ task นี้ (ใช้คำนวณเส้น Plan ใน S-Curve) · กรอกช่องเดียว ระบบเติมอีกช่องตามระยะเวลา · ✕ = ล้าง Baseline">Baseline
          <input type="date" id="msgPropBStart" value="${esc(task.bStart || '')}" style="width:122px;"> →
          <input type="date" id="msgPropBFinish" value="${esc(task.bFinish || '')}" style="width:122px;">
          ${task.bStart || task.bFinish ? '<button type="button" id="msgPropBClear" class="btn btn-ghost" style="padding:2px 7px;font-size:11px;" title="ล้าง Baseline ของ task นี้">✕</button>' : ''}
          ${task.bStart && (task.bStart !== task.start || task.bFinish !== task.finish) ? `<span style="font-family:var(--mono);color:${toDayNum(task.finish) > toDayNum(task.bFinish || task.finish) ? '#B91C1C' : '#15803D'};" title="Finish ปัจจุบันเทียบ Baseline Finish">${(d=>d > 0 ? '+' + d : String(d))(toDayNum(task.finish) - toDayNum(task.bFinish || task.finish))} วัน</span>` : ''}</label>
        <label>Total float <span style="font-family:var(--mono);color:var(--ink);">${task.float} วัน${task.critical ? ' · <b style="color:#B91C1C;">Critical</b>' : ''}</span></label>
        <label style="flex:1 1 auto;min-width:120px;">Notes <input type="text" id="msgPropNotes" value="${esc(task.notes || '')}" style="flex:1;min-width:0;"></label>`;
      box.querySelector('#msgPropCtype').addEventListener('change', event=>{
        const v = Number(event.target.value);
        commit(()=>{ const t = model.tasks[taskIndex(task.uid)]; t.ctype = v; t.cdate = hasConstraintDate(v) ? (t.cdate || t.start) : null; });
      });
      box.querySelector('#msgPropCdate').addEventListener('change', event=>{
        if(!isIsoDate(event.target.value)) return;
        commit(()=>{ model.tasks[taskIndex(task.uid)].cdate = event.target.value; });
      });
      box.querySelector('#msgPropNotes').addEventListener('change', event=>{
        commit(()=>{ model.tasks[taskIndex(task.uid)].notes = event.target.value; });
      });
      const onBaseline = ()=>{
        const startValue = box.querySelector('#msgPropBStart').value, finishValue = box.querySelector('#msgPropBFinish').value;
        commit(()=>{
          const t = model.tasks[taskIndex(task.uid)];
          if(!startValue && !finishValue){ t.bStart = null; t.bFinish = null; return; }
          let bStart = isIsoDate(startValue) ? startValue : null, bFinish = isIsoDate(finishValue) ? finishValue : null;
          // Fill a missing end from the task's current duration (working days).
          const cal = info.calendar, span = Math.max(1, t.span || 1);
          if(bStart && !bFinish) bFinish = t.milestone ? bStart : toIso(cal.dayAt(cal.index(toDayNum(bStart)) + span - 1));
          if(bFinish && !bStart) bStart = t.milestone ? bFinish : toIso(cal.dayAt(cal.index(toDayNum(bFinish) + 1) - span));
          if(bFinish < bStart) throw new Error('Baseline Finish ต้องไม่ก่อน Baseline Start');
          t.bStart = bStart; t.bFinish = bFinish;
        });
      };
      box.querySelector('#msgPropBStart').addEventListener('change', onBaseline);
      box.querySelector('#msgPropBFinish').addEventListener('change', onBaseline);
      const clearButton = box.querySelector('#msgPropBClear');
      if(clearButton) clearButton.addEventListener('click', ()=>commit(()=>{ const t = model.tasks[taskIndex(task.uid)]; t.bStart = null; t.bFinish = null; }));
    }

    function drawInfo(){
      const box = container.querySelector('#msgInfo');
      if(!box) return;
      const leaves = model.tasks.filter(t=>!t.summary);
      const crit = leaves.filter(t=>t.critical).length;
      const weightTotal = Math.round(leaves.reduce((sum, t)=>sum + (Number(t.weight) > 0 ? Number(t.weight) : 0), 0) * 100) / 100;
      const weightNote = weightTotal === 0 ? '<span title="ยังไม่ได้กรอก Weight % — S-Curve ใช้ระยะเวลาของแต่ละ Task เป็นน้ำหนักแทน">Weight: ยังไม่กรอก (ใช้ระยะเวลา)</span>'
        : Math.abs(weightTotal - 100) < 0.005 ? `<span>Weight รวม <b>${fmtWeight(weightTotal)}%</b> ✓</span>`
        : `<span class="msg-dirty" title="S-Curve จะปรับสัดส่วนให้รวมเป็น 100% อัตโนมัติ">⚠ Weight รวม ${fmtWeight(weightTotal)}% (ควรเป็น 100%)</span>`;
      box.innerHTML = `<span>📁 <b>${esc(model.name)}</b></span>
        <span>เริ่ม <b>${esc(model.start)}</b> → เสร็จ <b>${esc(info.projectFinish)}</b> (${info.calendar.workdaysBetween(toDayNum(model.start), toDayNum(info.projectFinish))} วันทำงาน)</span>
        <span>${model.tasks.length} tasks · Critical ${crit}</span>
        ${activeFilters().length ? `<span class="msg-dirty">🔎 กรองอยู่: แสดง ${visibleRows().length} / ${model.tasks.length} แถว</span>` : ''}
        ${sortState ? `<span class="msg-dirty">↕ เรียงตาม ${esc((COLUMNS.find(c=>c.key === sortState.key) || {}).label || '')} ${sortState.dir > 0 ? 'น้อย→มาก' : 'มาก→น้อย'} (เฉพาะการแสดงผล)</span>` : ''}
        ${weightNote}
        <span>ปฏิทิน: ${esc(model.calendar && model.calendar.name || '-')} (ทำงาน ${(model.calendar && Array.isArray(model.calendar.workWeek) ? model.calendar.workWeek : [1,1,1,1,1,1,1]).filter(Boolean).length} วัน/สัปดาห์${model.calendar && model.calendar.holidays && model.calendar.holidays.length ? ' · วันหยุด ' + model.calendar.holidays.length + ' รายการ' : ''})</span>
        ${model.sourceFile ? `<span>ที่มา: ${esc(model.sourceFile)}</span>` : ''}
        <span class="${dirty ? 'msg-dirty' : ''}">${dirty ? '● ยังไม่ได้บันทึก' : '✓ บันทึกแล้ว' + (lastSaved ? ' ' + esc(String(lastSaved).slice(0,16).replace('T',' ')) : '')}</span>
        ${serverAvailable ? '' : '<span class="msg-dirty">⚠ เชื่อมตาราง ms_project_schedules ไม่ได้ — รัน supabase/ms_project_schedule.sql (ระหว่างนี้เก็บฉบับร่างในเครื่อง)</span>'}`;
      drawLocalStore();
    }
    function drawLocalStore(){
      renderLocalStore(container.querySelector('#msgLocal'), [
        {key:DRAFT_KEY, label:'แผนงานฉบับร่าง (ยังไม่ได้บันทึก)', describe: v=>v && v.model && Array.isArray(v.model.tasks) ? v.model.tasks.length + ' tasks' : '',
          warn: dirty ? 'ระวัง: แผนที่แก้อยู่ตอนนี้ยังไม่ได้บันทึก — ถ้าปิดหน้าโดยไม่กดบันทึก การแก้ไขจะหาย' : ''},
        {key:COLS_KEY, label:'ความกว้างคอลัมน์ที่ปรับไว้', describe: v=>v ? Object.keys(v).length + ' คอลัมน์' : ''}
      ], esc, key=>{ if(key === COLS_KEY){ colWidths = {}; draw(); } });
    }

    function openNetwork(){
      const graph = networkDiagram(model, info);
      const overlay = document.createElement('div');
      overlay.className = 'msg-modal-bg';
      overlay.innerHTML = `<section class="msg-modal msg-network-modal" role="dialog" aria-modal="true" aria-label="CPM Network Diagram">
        <div class="msg-network-head"><h3>CPM Network Diagram (Activity on Node)</h3>
          <div class="row"><button type="button" class="btn btn-ghost" data-net="out" aria-label="ย่อ">−</button>
          <span data-net-scale>100%</span><button type="button" class="btn btn-ghost" data-net="in" aria-label="ขยาย">+</button>
          <button type="button" class="btn btn-ghost" data-net="close">ปิด</button></div></div>
        <div class="msg-network-note">แสดงทั้งแผน ไม่ขึ้นกับ Filter/Sort · ตัวเลขเป็นวันทำงานนับจากต้นโครงการ (เริ่มที่ 0; EF/LF คือจุดหลังสิ้นสุดงาน) · ES/EF = เริ่ม/เสร็จเร็วสุด · DR = ระยะเวลา · LS/LF = เริ่ม/เสร็จช้าสุด · TF = Total Float<br>
        สีแดง = Critical (TF ≤ 0) · สีส้ม = ใกล้วิกฤติ (TF 1–5) · เส้นแดง = ความสัมพันธ์ที่เป็นตัวกำหนดระหว่างงาน Critical · เลื่อนแผนภาพเพื่อดูงานทั้งหมด<br>
        ผลใช้ปฏิทิน Duration, Predecessor และ Constraint จาก Gantt; ไม่ได้คำนวณกำหนดส่งหรือพยากรณ์จาก % Done · วันที่บนการ์ดเป็นวันที่ในแผนปัจจุบัน ซึ่งอาจต่างจาก ES/EF สำหรับงาน ALAP</div>
        <div data-net-warning></div><div class="msg-network-scroll"><div data-net-size><div class="msg-network-stage"></div></div></div>
      </section>`;
      container.appendChild(overlay);
      const warning = overlay.querySelector('[data-net-warning]');
      const scroll = overlay.querySelector('.msg-network-scroll');
      const size = overlay.querySelector('[data-net-size]');
      const stage = overlay.querySelector('.msg-network-stage');
      let scale = 1;
      const close = ()=>{ overlay.remove(); const button = container.querySelector('[data-act="network"]'); if(button) button.focus(); };
      overlay.addEventListener('keydown', event=>{
        event.stopPropagation();
        if(event.key === 'Escape'){ event.preventDefault(); close(); }
      });
      overlay.addEventListener('click', event=>{
        const action = event.target.closest('[data-net]');
        if(!action) return;
        if(action.dataset.net === 'close'){ close(); return; }
        scale = Math.max(0.3, Math.min(1.5, Math.round((scale + (action.dataset.net === 'in' ? 0.1 : -0.1)) * 10) / 10));
        stage.style.transform = `scale(${scale})`;
        size.style.width = (width * scale) + 'px';
        size.style.height = (height * scale) + 'px';
        overlay.querySelector('[data-net-scale]').textContent = Math.round(scale * 100) + '%';
      });
      const problems = [];
      if(graph.loop) problems.push('พบความสัมพันธ์แบบวงวน ไม่สามารถวิเคราะห์ CPM ได้ กรุณาตรวจสอบ Predecessors');
      if(graph.missing.length){
        const details = graph.missing.slice(0, 8).map(item=>model.tasks[item.to].wbs + ' ' + model.tasks[item.to].name + ' → UID ' + item.uid).join(', ');
        problems.push('พบ Predecessor ที่ไม่มีในแผน ' + graph.missing.length + ' รายการ ไม่สามารถวิเคราะห์ CPM ได้ กรุณาแก้ไขข้อมูลก่อน: ' + details + (graph.missing.length > 8 ? ' ...' : ''));
      }
      if(graph.hasSummaryLinks) problems.push('มีความสัมพันธ์กับ Summary task: แสดงตามข้อมูลต้นฉบับ แต่ค่า Summary ไม่ใช่ CPM ของงานเดี่ยว และไม่ระบุเส้น Critical ที่เชื่อม Summary');
      if(problems.length) warning.innerHTML = `<div class="msg-network-warning">${problems.map(esc).join('<br>')}</div>`;
      let width = 0, height = 0;
      if(graph.loop || graph.missing.length){
        scroll.innerHTML = '<div class="dash-empty" style="padding:40px;">ไม่สามารถแสดงผลวิเคราะห์ได้จนกว่าจะแก้ไขข้อมูลข้างต้น</div>';
      }else if(!graph.nodes.length){
        scroll.innerHTML = '<div class="dash-empty" style="padding:40px;">ไม่มี Task สำหรับวิเคราะห์</div>';
      }else{
        const layout = layoutNetwork(graph), {positions, routes} = layout;
        width = layout.width;
        height = layout.height;
        stage.style.width = size.style.width = width + 'px';
        stage.style.height = size.style.height = height + 'px';
        const drawLine = ({link, path, mid, y2})=>{
          const color = link.critical ? '#DC2626' : '#94A3B8';
          const label = link.type + (link.lag ? (link.lag > 0 ? '+' : '') + link.lag + 'd' : '');
          return `<path d="${path}" fill="none" stroke="${color}" stroke-width="${link.critical ? 2.5 : 1.5}" ${link.critical ? 'stroke-dasharray="5 3"' : ''} marker-end="url(#msg-net-arrow${link.critical ? '-critical' : ''})"><title>${esc(label)}</title></path>
            <text x="${mid + 2}" y="${y2 - 4}" fill="${color}" font-size="9">${esc(label)}</text>`;
        };
        const normalRoutes = routes.filter(route=>!route.link.critical), criticalRoutes = routes.filter(route=>route.link.critical);
        const lines = normalRoutes.map(drawLine).join('') +
          criticalRoutes.map(route=>`<path d="${route.path}" fill="none" stroke="#F8FAFC" stroke-width="4"></path>`).join('') +
          criticalRoutes.map(drawLine).join('');
        const metric = (label, value)=>`<span><small>${label}</small>${value}</span>`;
        const cards = graph.nodes.map(index=>{
          const task = model.tasks[index], p = positions.get(index), summary = task.summary;
          const cls = !summary && task.critical ? 'critical' : !summary && task.float <= 5 ? 'near' : '';
          const values = summary ? ['–','–','–','–','–','–'] : [info.earlyStart[index], task.span, info.earlyFinish[index], info.lateStart[index], task.float, info.lateFinish[index]];
          return `<div class="msg-network-node ${cls}" style="left:${p.x}px;top:${p.y}px;height:${p.height}px" title="${esc(task.wbs + ' ' + task.name + ' · ' + task.start + ' → ' + task.finish)}">
            <div class="msg-network-metrics">${metric('ES', values[0])}${metric('DR', values[1])}${metric('EF', values[2])}</div>
            <div class="msg-network-name"><b>${esc(task.wbs + ' ' + task.name)}</b>${summary ? 'Summary' : esc(task.start + ' → ' + task.finish + ' · ' + Math.round(task.pct || 0) + '%')}</div>
            <div class="msg-network-metrics late">${metric('LS', values[3])}${metric('TF', values[4])}${metric('LF', values[5])}</div></div>`;
        }).join('');
        stage.innerHTML = `<svg width="${width}" height="${height}" aria-hidden="true"><defs><marker id="msg-net-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="#64748B"></path></marker><marker id="msg-net-arrow-critical" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="#DC2626"></path></marker></defs>${lines}</svg>${cards}`;
      }
      overlay.querySelector('[data-net="close"]').focus();
    }

    function drawShell(){
      const available = container.clientWidth || 1200;
      leftWidth = Math.max(360, Math.min(leftWidth, Math.round(available * 0.45)));
      container.innerHTML = `<div class="msg-root" tabindex="0">
        <div class="msg-toolbar">
          <label class="btn btn-ghost" style="cursor:pointer;">📥 นำเข้า MS Project XML<input type="file" id="msgFile" accept=".xml,text/xml" hidden></label>
          <button class="btn btn-ghost" type="button" data-act="sample" title="โหลด ${esc(context.defaultFile || 'Work schedule_041226.xml')}">📄 ไฟล์ล่าสุด</button>
          <button class="btn btn-ghost" type="button" id="msgSave" data-act="save" style="background:var(--progress);border-color:var(--progress);color:#fff;">💾 บันทึก</button>
          <button class="btn btn-ghost" type="button" data-act="exportXml" title="ส่งออกกลับไปเปิดใน MS Project">⬆ Export MS Project</button>
          <button class="btn btn-ghost" type="button" data-act="exportXlsx">⬆ Export Excel</button>
          <button class="btn btn-ghost" type="button" data-act="print" title="พิมพ์ตาราง + กราฟ Gantt (A3 แนวนอน) ตามที่กรอง/เรียง/ย่อหัวข้ออยู่">🖨 พิมพ์</button>
          <span class="sep"></span>
          <button class="btn btn-ghost" type="button" data-act="undo" title="Ctrl+Z">↶</button>
          <button class="btn btn-ghost" type="button" data-act="redo" title="Ctrl+Y">↷</button>
          <span class="sep"></span>
          <button class="btn btn-ghost" type="button" data-act="addTask" title="Insert">＋ Task</button>
          <button class="btn btn-ghost" type="button" data-act="addMilestone" title="Shift+Insert">◆ Milestone</button>
          <button class="btn btn-ghost" type="button" data-act="delete" title="Delete">🗑</button>
          <button class="btn btn-ghost" type="button" data-act="outdent" title="Shift+Tab">⇤</button>
          <button class="btn btn-ghost" type="button" data-act="indent" title="Tab">⇥</button>
          <button class="btn btn-ghost" type="button" data-act="moveUp" title="ย้าย Task ที่เลือก (พร้อมงานย่อย) ขึ้น · Alt+↑">▲</button>
          <button class="btn btn-ghost" type="button" data-act="moveDown" title="ย้าย Task ที่เลือก (พร้อมงานย่อย) ลง · Alt+↓">▼</button>
          <button class="btn btn-ghost" type="button" data-act="link" title="เชื่อม Task ที่เลือก (FS)">🔗 Link</button>
          <button class="btn btn-ghost" type="button" data-act="unlink" title="ยกเลิกการเชื่อม Task ที่เลือก">⛓ Unlink</button>
          <span class="sep"></span>
          ${Object.keys(SCALES).map(key=>`<button class="btn btn-ghost" type="button" data-scale="${key}">${{day:'Days',week:'Weeks',month:'Months',quarter:'Quarters'}[key]}</button>`).join('')}
          <button class="btn btn-ghost" type="button" data-act="fit" title="แสดงทั้งโครงการ">⛶</button>
          <button class="btn btn-ghost" type="button" data-act="today">Today</button>
          <button class="btn btn-ghost" type="button" data-act="critical">Critical path</button>
          <button class="btn btn-ghost" type="button" data-act="network" title="แสดง CPM Network Diagram">🔀 CPM Network</button>
          <button class="btn btn-ghost" type="button" data-act="baseline">Baseline</button>
          <button class="btn btn-ghost" type="button" data-act="saveBaseline" title="ใช้วันที่ปัจจุบันเป็น Baseline">Set baseline</button>
          <button class="btn btn-ghost" type="button" data-act="calendar" title="กำหนดวันทำงานในสัปดาห์และวันหยุดพิเศษ">📅 ปฏิทิน</button>
          <button class="btn btn-ghost" type="button" data-act="expand">▾ All</button>
          <button class="btn btn-ghost" type="button" data-act="collapse">▸ All</button>
          <button class="btn btn-ghost" type="button" data-act="clearFilter" title="ล้างตัวกรองและการเรียงลำดับทุกคอลัมน์">✕ ล้าง Filter/Sort</button>
        </div>
        <div class="msg-info" id="msgInfo"></div>
        <div class="ls-bar" id="msgLocal" hidden></div>
        <div class="msg-props" id="msgProps"></div>
        <div class="msg-split">
          <div class="msg-left" style="width:${leftWidth}px;"></div>
          <div class="msg-splitter" title="ลากเพื่อปรับความกว้าง"></div>
          <div class="msg-right"></div>
        </div>
        <div class="msg-help">
          <b>แก้ไขในตาราง:</b> ดับเบิลคลิกช่อง (หรือ <kbd>F2</kbd> แก้ชื่อ) แล้ว <kbd>Enter</kbd> บันทึก / <kbd>Esc</kbd> ยกเลิก · Predecessors ใช้เลขแถวแบบ MS Project เช่น <kbd>3</kbd>, <kbd>5SS</kbd>, <kbd>7FF+2</kbd>, <kbd>2FS-1d</kbd> · แก้ Start = Start no earlier than
          · <b>หัวตาราง:</b> พิมพ์ในช่อง "กรอง" ใต้ชื่อคอลัมน์เพื่อกรอง (คอลัมน์ตัวเลข/วันที่ใช้ <kbd>&gt;0</kbd>, <kbd>&lt;=2027-06-30</kbd> ได้; <kbd>Esc</kbd> ล้างช่อง) แสดง Task ที่ตรงพร้อมหัวข้อแม่ · คลิกชื่อคอลัมน์เพื่อ Sort (น้อย→มาก ▲ / มาก→น้อย ▼ / ยกเลิก) เรียงภายในหัวข้อเดียวกันโดยงานย่อยยังอยู่ใต้หัวข้อแม่ และไม่เปลี่ยนลำดับจริงของแผน (คลิก # เพื่อกลับลำดับเดิม) · ลากขอบขวาของหัวคอลัมน์เพื่อขยาย/ลดความกว้าง ดับเบิลคลิกขอบเพื่อคืนค่าเดิม
          · <b>Baseline:</b> ปุ่ม Set baseline = ใช้วันที่ปัจจุบันของทุก task; แก้ราย task ได้ที่ช่อง Baseline ในแถบด้านบนเมื่อเลือก task (✕ = ล้าง)
          · <b>Weight %:</b> ดับเบิลคลิกช่อง Weight % ของ Task ย่อยเพื่อกรอก % ของทั้งโครงการ (เว้นว่าง = 0) หัวข้อรวมแสดงผลรวมให้อัตโนมัติ ทั้งโครงการควรรวมเป็น 100% — ใช้ใน S-Curve และรวม % Done ของหัวข้อ (ถ้ายังไม่กรอกเลยจะใช้ระยะเวลาแทน)
          · <b>Constraint:</b> As late as possible เลื่อน task ให้ช้าที่สุดโดยไม่เลื่อนงานถัดไปหรือวันเสร็จโครงการ; หาก XML มี Constraint ชนิดที่ไม่รองรับ ระบบจะแจ้งและไม่เปลี่ยนค่าเอง
          · <b>CPM Network:</b> แสดงงานและ Predecessors ทั้งแผน โดยไม่ใช้ Filter/Sort; ค่า ES/EF/LS/LF เป็นจำนวนวันทำงานนับจากต้นโครงการ (EF/LF คือจุดสิ้นสุดหลังจบงาน), TF คือ Total Float
          · <b>บนกราฟ:</b> ลากแท่งเพื่อเลื่อน, ลากขอบขวาเพื่อเปลี่ยนระยะเวลา, ชี้แท่งแล้วลากจุดวงกลมไปยังอีกแท่งเพื่อเชื่อม (ปลาย→ต้น = FS, ต้น→ต้น = SS, ปลาย→ปลาย = FF, ต้น→ปลาย = SF), คลิกเส้นลูกศรเพื่อแก้ชนิด/Lag หรือลบ
          · <kbd>↑</kbd><kbd>↓</kbd> เลือกแถว, <kbd>Insert</kbd> เพิ่ม Task, <kbd>Delete</kbd> ลบ, <kbd>Tab</kbd>/<kbd>Shift+Tab</kbd> ย่อ/ขยายระดับ, <kbd>Alt+↑</kbd>/<kbd>Alt+↓</kbd> (หรือ ▲▼) ย้าย Task ขึ้น/ลงพร้อมงานย่อย, <kbd>Ctrl+Z</kbd>/<kbd>Ctrl+Y</kbd>, <kbd>Ctrl</kbd>+ล้อเมาส์ซูม
        </div>
      </div>`;
      bindShell();
    }

    function draw(){
      // Another page may have replaced the container while an async save/load was pending.
      if(destroyed || (rootRef && !container.contains(rootRef))){ destroyed = true; return; }
      if(!rootRef){ drawShell(); rootRef = container.querySelector('.msg-root'); }
      const empty = !model;
      container.querySelectorAll('[data-act]:not([data-act="sample"]),[data-scale]').forEach(button=>{ button.disabled = empty; });
      container.querySelector('#msgFile').disabled = false;
      container.querySelector('.msg-left').style.display = empty ? 'none' : '';
      container.querySelector('.msg-splitter').style.display = empty ? 'none' : '';
      if(empty){
        drawLocalStore();
        container.querySelector('#msgInfo').innerHTML = serverAvailable ? '' : '<span class="msg-dirty">⚠ เชื่อมตาราง ms_project_schedules ไม่ได้ — รัน supabase/ms_project_schedule.sql ใน Supabase ก่อน (ระหว่างนี้จะเก็บข้อมูลไว้ในเครื่อง)</span>';
        container.querySelector('.msg-left').innerHTML = '';
        container.querySelector('.msg-right').innerHTML = '<div class="dash-empty" style="padding:40px;">ยังไม่มีแผนงาน — กด "📥 นำเข้า MS Project XML" แล้วเลือกไฟล์ที่ Save As เป็น XML จาก MS Project (เช่น Work schedule_041226.xml)</div>';
        return;
      }
      container.querySelectorAll('[data-scale]').forEach(button=>button.classList.toggle('on', Math.abs(SCALES[button.dataset.scale] - ppd) < 0.01));
      container.querySelector('[data-act="critical"]').classList.toggle('on', showCritical);
      container.querySelector('[data-act="baseline"]').classList.toggle('on', showBaseline);
      container.querySelector('[data-act="undo"]').disabled = !undoStack.length;
      container.querySelector('[data-act="redo"]').disabled = !redoStack.length;
      container.querySelector('[data-act="clearFilter"]').disabled = !activeFilters().length && !sortState;
      ['moveUp','moveDown'].forEach(act=>{
        const button = container.querySelector(`[data-act="${act}"]`);
        button.disabled = !!sortState;
        button.title = sortState ? 'ยกเลิกการ Sort ก่อน (คลิกหัวคอลัมน์ # หรือ ✕ ล้าง Filter/Sort) จึงจะย้าย Task ได้' : (act === 'moveUp' ? 'ย้าย Task ที่เลือก (พร้อมงานย่อย) ขึ้น · Alt+↑' : 'ย้าย Task ที่เลือก (พร้อมงานย่อย) ลง · Alt+↓');
      });
      drawInfo();
      drawProps();
      drawTable();
      drawChart();
    }

    // ---------- editing ----------
    function startEdit(uid, field){
      const task = model.tasks[taskIndex(uid)];
      if(!task || !field || (task.summary && field !== 'name')) return;
      const td = container.querySelector(`.msg-left tr[data-uid="${uid}"] td[data-field="${field}"]`);
      if(!td) return;
      const rowOf = rowOfUid();
      const value = {
        name: task.name, dur: task.milestone ? 0 : task.dur, start: task.start, finish: task.finish, pct: Math.round(task.pct || 0),
        weight: Number(task.weight) > 0 ? Number(task.weight) : '',
        preds: (task.preds || []).map(link=>formatPred(link, rowOf)).filter(Boolean).join(', ')
      }[field];
      const type = field === 'start' || field === 'finish' ? 'date' : field === 'dur' || field === 'pct' || field === 'weight' ? 'number' : 'text';
      td.innerHTML = `<input type="${type}" value="${esc(String(value))}" ${type === 'number' ? 'min="0"' : ''} ${field === 'pct' || field === 'weight' ? 'max="100"' : ''} ${field === 'weight' ? 'step="any"' : ''}>`;
      const input = td.querySelector('input');
      editing = {uid, field};
      input.focus();
      if(input.select) try{ input.select(); }catch(e){}
      let done = false;
      const finish = apply => {
        if(done) return; done = true; editing = null;
        if(apply && input.value !== String(value)) applyEdit(uid, field, input.value);
        else draw();
        container.querySelector('.msg-root').focus({preventScroll:true});
      };
      input.addEventListener('keydown', event=>{
        event.stopPropagation();
        if(event.key === 'Enter'){ event.preventDefault(); finish(true); }
        else if(event.key === 'Escape'){ event.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', ()=>finish(true));
    }
    function applyEdit(uid, field, raw){
      commit(()=>{
        const task = model.tasks[taskIndex(uid)];
        const cal = info.calendar;
        if(field === 'name'){
          if(!raw.trim()) throw new Error('ชื่อ Task ห้ามว่าง');
          task.name = raw.trim();
        }else if(field === 'dur'){
          const days = Math.round(Number(raw));
          if(!Number.isFinite(days) || days < 0) throw new Error('Duration ต้องเป็นตัวเลข 0 ขึ้นไป');
          task.dur = days; task.milestone = days === 0;
        }else if(field === 'start'){
          if(!isIsoDate(raw)) throw new Error('วันที่ไม่ถูกต้อง');
          task.ctype = 4; task.cdate = toIso(cal.dayAt(cal.index(toDayNum(raw))));
        }else if(field === 'finish'){
          if(!isIsoDate(raw)) throw new Error('วันที่ไม่ถูกต้อง');
          if(raw < task.start) throw new Error('Finish ต้องไม่ก่อน Start');
          task.dur = Math.max(1, cal.workdaysBetween(toDayNum(task.start), toDayNum(raw)));
          task.milestone = false;
        }else if(field === 'pct'){
          const pct = Number(raw);
          if(!Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error('% Done ต้องอยู่ระหว่าง 0-100');
          task.pct = pct;
        }else if(field === 'weight'){
          const text = String(raw).trim();
          const weight = text === '' ? 0 : Number(text);
          if(!Number.isFinite(weight) || weight < 0 || weight > 100) throw new Error('Weight % ต้องอยู่ระหว่าง 0-100 (เว้นว่าง = 0)');
          if(weight > 0) task.weight = Math.round(weight * 10000) / 10000; else delete task.weight;
        }else if(field === 'preds'){
          const uidOfRow = row => model.tasks[row - 1] ? model.tasks[row - 1].uid : undefined;
          const preds = parsePreds(raw, uidOfRow);
          if(preds.some(link=>link.uid === uid)) throw new Error('Task เชื่อมกับตัวเองไม่ได้');
          task.preds = preds;
        }
      });
    }

    function selectedIndexes(){
      return model.tasks.map((task, index)=>selected.has(task.uid) ? index : -1).filter(index=>index >= 0);
    }
    function addTask(milestone){
      const sel = selectedIndexes();
      const at = sel.length ? sel[0] : model.tasks.length;
      const ref = model.tasks[at] || model.tasks[model.tasks.length - 1];
      const uid = nextUid();
      commit(()=>{
        model.tasks.splice(at, 0, {uid, name: milestone ? 'New milestone' : 'New task', level: ref ? ref.level : 1, dur: milestone ? 0 : 1, milestone, pct:0, ctype:0, cdate:null, preds:[], start:model.start, finish:model.start, bStart:null, bFinish:null, notes:''});
      });
      selected = new Set([uid]); anchorUid = uid; draw();
      requestAnimationFrame(()=>startEdit(uid, 'name'));
    }
    function deleteSelected(){
      const sel = selectedIndexes();
      if(!sel.length) return;
      const remove = new Set();
      sel.forEach(index=>{ for(let k = index; k < descendantsEnd(index); k++) remove.add(model.tasks[k].uid); });
      if(!confirm(`ลบ ${remove.size} task${remove.size > sel.length ? ' (รวม task ย่อย)' : ''} ใช่หรือไม่?`)) return;
      commit(()=>{
        model.tasks = model.tasks.filter(task=>!remove.has(task.uid));
        model.tasks.forEach(task=>{ task.preds = (task.preds || []).filter(link=>!remove.has(link.uid)); });
        if(!model.tasks.length) throw new Error('ต้องมีอย่างน้อย 1 task');
      });
      selected = new Set(); draw();
    }
    // Move the selected task(s) — each with its sub tasks — above/below the neighbouring sibling,
    // keeping the outline (like MS Project). Links use UIDs, so they stay intact.
    function moveRows(delta){
      const sel = selectedIndexes();
      if(!sel.length) return;
      const roots = sel.filter(index=>{
        for(let p = index - 1, lvl = model.tasks[index].level; p >= 0; p--){
          if(model.tasks[p].level < lvl){ if(selected.has(model.tasks[p].uid)) return false; lvl = model.tasks[p].level; }
        }
        return true;
      });
      const level = model.tasks[roots[0]].level;
      const start = roots[0], end = descendantsEnd(roots[roots.length - 1]);
      // The selection must be one contiguous run of siblings.
      const blocks = [];
      for(let k = start; k < end; k = descendantsEnd(k)) blocks.push(k);
      if(blocks.length !== roots.length || blocks.some((k, r)=>k !== roots[r] || model.tasks[k].level !== level)){
        toast('เลือก Task ที่อยู่ติดกันและอยู่ระดับเดียวกันเพื่อย้ายพร้อมกัน', true); return;
      }
      let from, to;
      if(delta < 0){
        let p = start - 1;
        while(p >= 0 && model.tasks[p].level > level) p--;
        if(p < 0 || model.tasks[p].level < level){ toast('อยู่บนสุดของกลุ่มแล้ว (ใช้ ⇤ เพื่อย้ายออกจากกลุ่ม)', true); return; }
        from = p; to = end;
        commit(()=>{ const block = model.tasks.slice(start, end); model.tasks.splice(start, end - start); model.tasks.splice(from, 0, ...block); });
      }else{
        if(end >= model.tasks.length || model.tasks[end].level !== level){ toast('อยู่ล่างสุดของกลุ่มแล้ว (ใช้ ⇤ เพื่อย้ายออกจากกลุ่ม)', true); return; }
        from = start; to = descendantsEnd(end);
        commit(()=>{ const next = model.tasks.slice(end, to); model.tasks.splice(end, to - end); model.tasks.splice(from, 0, ...next); });
      }
      void to;
      refreshSelection();
      const first = container.querySelector('.msg-left tr.sel');
      if(first) first.scrollIntoView({block:'nearest'});
    }
    function indent(delta){
      const sel = selectedIndexes();
      if(!sel.length) return;
      commit(()=>{
        const moved = new Set();
        sel.forEach(index=>{
          if(moved.has(index)) return;
          const task = model.tasks[index];
          const end = descendantsEnd(index);
          if(delta > 0){
            const prev = model.tasks[index - 1];
            if(!prev || prev.level < task.level) return;
          }else if(task.level <= 1) return;
          for(let k = index; k < end; k++){ model.tasks[k].level += delta; moved.add(k); }
        });
      });
    }
    function linkSelected(){
      const sel = selectedIndexes();
      if(sel.length < 2){ toast('เลือกอย่างน้อย 2 task (Ctrl/Shift + คลิก) เพื่อเชื่อมแบบ FS', true); return; }
      commit(()=>{
        for(let k = 1; k < sel.length; k++){
          const pred = model.tasks[sel[k - 1]], succ = model.tasks[sel[k]];
          succ.preds = succ.preds || [];
          if(!succ.preds.some(link=>link.uid === pred.uid)) succ.preds.push({uid:pred.uid, type:'FS', lag:0});
        }
      });
    }
    function unlinkSelected(){
      const sel = selectedIndexes();
      if(!sel.length) return;
      const uids = new Set(sel.map(index=>model.tasks[index].uid));
      commit(()=>{
        if(sel.length === 1){ model.tasks[sel[0]].preds = []; model.tasks.forEach(task=>{ task.preds = (task.preds || []).filter(link=>link.uid !== model.tasks[sel[0]].uid); }); }
        else sel.forEach(index=>{ const task = model.tasks[index]; task.preds = (task.preds || []).filter(link=>!uids.has(link.uid)); });
      });
    }
    // ---------- working calendar (work week + holidays) ----------
    const WEEKDAY_TH = ['อา','จ','อ','พ','พฤ','ศ','ส'];
    const WEEK_PRESETS = [
      {label:'7 วัน (ทุกวัน)', week:[true,true,true,true,true,true,true]},
      {label:'6 วัน (หยุดอาทิตย์)', week:[false,true,true,true,true,true,true]},
      {label:'5 วัน (จ–ศ)', week:[false,true,true,true,true,true,false]}
    ];
    function openCalendarDialog(){
      document.querySelectorAll('.msg-modal-bg').forEach(el=>el.remove());
      const current = model.calendar || {};
      const draft = {
        name: current.name || 'Standard',
        workWeek: Array.isArray(current.workWeek) && current.workWeek.length === 7 ? current.workWeek.slice() : [true,true,true,true,true,true,true],
        holidays: (current.holidays || []).map(h=>({from:h.from || '', to:h.to || '', name:h.name || ''}))
      };
      const bg = document.createElement('div');
      bg.className = 'msg-modal-bg';
      document.body.appendChild(bg);
      const close = ()=>bg.remove();
      bg.addEventListener('pointerdown', event=>{ if(event.target === bg) close(); });

      // Result preview: project finish with the edited calendar (computed on a copy).
      const preview = ()=>{
        try{
          if(!draft.workWeek.some(Boolean)) return '<span style="color:var(--danger);">ต้องมีวันทำงานอย่างน้อย 1 วัน</span>';
          const copy = JSON.parse(snapshot());
          copy.calendar = {name:draft.name, workWeek:draft.workWeek, holidays:draft.holidays.filter(h=>isIsoDate(h.from) && isIsoDate(h.to) && h.from <= h.to)};
          const result = schedule(copy);
          const days = result.calendar.workdaysBetween(toDayNum(copy.start), toDayNum(result.projectFinish));
          const changed = result.projectFinish !== info.projectFinish;
          return `วันเสร็จโครงการ: <b>${esc(info.projectFinish)}</b>${changed ? ` → <b style="color:${result.projectFinish > info.projectFinish ? 'var(--danger)' : '#15803D'};">${esc(result.projectFinish)}</b>` : ' (ไม่เปลี่ยน)'} · ${days} วันทำงาน`;
        }catch(error){ return '<span style="color:var(--danger);">' + esc(error.message) + '</span>'; }
      };
      const render = ()=>{
        const sorted = draft.holidays.map((h, i)=>({...h, i}));
        bg.innerHTML = `<div class="msg-modal" role="dialog" aria-label="ปฏิทินการทำงาน">
          <h3>📅 ปฏิทินการทำงาน</h3>
          <label class="row">ชื่อปฏิทิน <input type="text" data-cal="name" value="${esc(draft.name)}" style="flex:1;"></label>
          <div class="sec">วันทำงานในสัปดาห์</div>
          <div class="row">${[1,2,3,4,5,6,0].map(d=>`<label class="day ${draft.workWeek[d] ? 'on' : ''}"><input type="checkbox" data-day="${d}" ${draft.workWeek[d] ? 'checked' : ''}> ${WEEKDAY_TH[d]}</label>`).join('')}
            <span style="flex:1"></span>${WEEK_PRESETS.map((p, i)=>`<button type="button" class="btn btn-ghost" data-preset="${i}">${p.label}</button>`).join('')}</div>
          <div class="sec">วันหยุดพิเศษ (${draft.holidays.length})</div>
          <div class="hol-wrap"><table><thead><tr><th>ตั้งแต่</th><th>ถึง</th><th>ชื่อวันหยุด</th><th></th></tr></thead><tbody>
            ${sorted.length ? sorted.map(h=>`<tr data-h="${h.i}" class="${isIsoDate(h.from) && isIsoDate(h.to) && h.from <= h.to ? '' : 'bad'}">
              <td><input type="date" data-hf="from" value="${esc(h.from)}"></td><td><input type="date" data-hf="to" value="${esc(h.to)}"></td>
              <td><input type="text" data-hf="name" value="${esc(h.name)}" placeholder="เช่น วันสงกรานต์"></td>
              <td><button type="button" class="btn btn-ghost del" data-hdel="${h.i}" title="ลบ">🗑</button></td></tr>`).join('')
              : '<tr><td colspan="4" style="color:var(--muted);text-align:center;padding:10px;">ยังไม่มีวันหยุดพิเศษ</td></tr>'}
          </tbody></table></div>
          <div class="row"><button type="button" class="btn btn-ghost" data-hadd>＋ เพิ่มวันหยุด</button>
            <button type="button" class="btn btn-ghost" data-hsort>↕ เรียงตามวันที่</button>
            <span style="color:var(--muted);font-size:11px;">วันหยุดวันเดียวให้ใส่ "ตั้งแต่" กับ "ถึง" วันเดียวกัน</span></div>
          <div class="pv" data-preview>${preview()}</div>
          <div class="note">ระยะเวลา (Duration) ของ task นับเป็นวันทำงาน — เมื่อเปลี่ยนวันทำงาน/วันหยุด วันที่ Start/Finish จะถูกคำนวณใหม่ (Baseline ไม่เปลี่ยน ใช้เทียบความล่าช้าได้) และ S-Curve จะใช้ปฏิทินนี้ด้วย</div>
          <div class="row" style="justify-content:flex-end;"><button type="button" class="btn btn-ghost" data-cancel>ยกเลิก</button>
            <button type="button" class="btn btn-ghost" data-apply style="background:var(--progress);border-color:var(--progress);color:#fff;">ใช้ปฏิทินนี้</button></div>
        </div>`;
      };
      const refreshPreview = ()=>{ const box = bg.querySelector('[data-preview]'); if(box) box.innerHTML = preview(); };
      render();
      bg.addEventListener('input', event=>{
        const el = event.target;
        if(el.dataset.cal === 'name'){ draft.name = el.value; return; }
        const tr = el.closest('tr[data-h]');
        if(tr && el.dataset.hf){
          const h = draft.holidays[Number(tr.dataset.h)];
          h[el.dataset.hf] = el.value;
          if(el.dataset.hf === 'from' && isIsoDate(el.value) && (!isIsoDate(h.to) || h.to < el.value)){ h.to = el.value; tr.querySelector('[data-hf="to"]').value = el.value; }
          tr.classList.toggle('bad', !(isIsoDate(h.from) && isIsoDate(h.to) && h.from <= h.to));
          if(el.dataset.hf !== 'name') refreshPreview();
        }
      });
      bg.addEventListener('change', event=>{
        const el = event.target;
        if(el.dataset.day !== undefined){ draft.workWeek[Number(el.dataset.day)] = el.checked; render(); }
      });
      bg.addEventListener('click', event=>{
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
        else if(el.hasAttribute('data-hsort')){ draft.holidays.sort((a, b)=>(a.from || '9').localeCompare(b.from || '9')); render(); }
        else if(el.hasAttribute('data-cancel')) close();
        else if(el.hasAttribute('data-apply')){
          if(!draft.workWeek.some(Boolean)){ toast('ต้องมีวันทำงานอย่างน้อย 1 วัน', true); return; }
          const bad = draft.holidays.filter(h=>(h.from || h.to) && !(isIsoDate(h.from) && isIsoDate(h.to) && h.from <= h.to));
          if(bad.length){ toast('วันหยุด ' + bad.length + ' รายการวันที่ไม่ถูกต้อง (ถึง ต้องไม่ก่อน ตั้งแต่) — แก้หรือลบก่อน', true); return; }
          const holidays = draft.holidays.filter(h=>h.from && h.to).sort((a, b)=>a.from.localeCompare(b.from)).map(h=>({from:h.from, to:h.to, name:h.name.trim()}));
          if(commit(()=>{ model.calendar = {name: draft.name.trim() || 'Standard', workWeek: draft.workWeek.slice(), holidays}; })){
            close();
            toast('ใช้ปฏิทินใหม่แล้ว (วันทำงาน ' + draft.workWeek.filter(Boolean).length + ' วัน/สัปดาห์ · วันหยุด ' + holidays.length + ' รายการ) — กด "บันทึก" เพื่อเก็บขึ้นระบบ');
          }
        }
      });
      bg.addEventListener('keydown', event=>{ event.stopPropagation(); if(event.key === 'Escape') close(); });
    }
    function setBaseline(){
      if(!confirm('ใช้วันที่ Start/Finish ปัจจุบันเป็น Baseline ใหม่ใช่หรือไม่?')) return;
      commit(()=>{ model.tasks.forEach(task=>{ task.bStart = task.start; task.bFinish = task.finish; }); });
      showBaseline = true; draw();
    }
    function exportXml(){
      const xml = toMsProjectXml(JSON.parse(snapshot()));
      const blob = new Blob([xml], {type:'application/xml'});
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (model.name || 'schedule').replace(/[\\/:*?"<>|]+/g, '_') + ' - edited.xml';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(a.href), 1000);
    }
    // Print: one row per task (table columns + a bar cell scaled to the project range), so rows never
    // misalign across page breaks; respects the current filter, sort and collapsed groups.
    function printGantt(){
      const rows = visibleRows();
      if(!rows.length){ toast('ไม่มีแถวให้พิมพ์', true); return; }
      const tasks = rows.map(index=>model.tasks[index]);
      const days = tasks.flatMap(t=>[t.start, t.finish].concat(showBaseline ? [t.bStart, t.bFinish] : [])).filter(isIsoDate).map(toDayNum);
      const from = Math.min(...days) - 3, to = Math.max(...days) + 4, span = to - from;
      const pos = day => (100 * (day - from) / span).toFixed(3) + '%';
      const months = [];
      for(let d = new Date(from * DAY_MS); ; d.setUTCMonth(d.getUTCMonth() + 1, 1)){
        const day = Math.max(from, Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY_MS));
        if(day >= to) break;
        months.push({day, label: MONTHS[d.getUTCMonth()] + ' ' + String(d.getUTCFullYear()).slice(2)});
      }
      // Skip the label of a partial first month that is too narrow to read.
      const labels = months.filter((m, i)=>((months[i + 1] ? months[i + 1].day : to) - m.day) >= Math.max(10, span * 0.025));
      const grid = months.map(m=>`<i class="g" style="left:${pos(m.day)}"></i>`).join('');
      const todayIso = context.todayISO ? context.todayISO() : toIso(Math.floor(Date.now() / DAY_MS));
      const today = toDayNum(todayIso);
      const todayLine = today > from && today < to ? `<i class="t" style="left:${pos(today)}"></i>` : '';
      const rowOf = rowOfUid();
      // Task name next to the bar like on screen; near the right edge it goes to the left of the bar so it isn't cut off.
      const label = (task, s, f)=>{
        if(task.summary) return '';
        const text = esc(task.name) + (task.milestone ? ' ' + esc(task.start.slice(5)) : '');
        return (f - from) / span > 0.72
          ? `<span class="lb lt" style="right:calc(100% - ${pos(s)} + ${task.milestone ? 8 : 3}px)">${text}</span>`
          : `<span class="lb" style="left:calc(${pos(f)} + ${task.milestone ? 8 : 3}px)">${text}</span>`;
      };
      const bar = task=>{
        const s = toDayNum(task.start), f = toDayNum(task.finish) + 1;
        const crit = showCritical && task.critical ? ' crit' : '';
        const base = showBaseline && isIsoDate(task.bStart) && isIsoDate(task.bFinish)
          ? `<i class="b" style="left:${pos(toDayNum(task.bStart))};width:calc(${pos(toDayNum(task.bFinish) + 1)} - ${pos(toDayNum(task.bStart))})"></i>` : '';
        if(task.summary) return base + `<i class="s${crit}" style="left:${pos(s)};width:calc(${pos(f)} - ${pos(s)})"></i>`;
        if(task.milestone) return base + `<i class="m${crit}" style="left:${pos(s)}"></i>` + label(task, s, s);
        return base + `<i class="r${crit}" style="left:${pos(s)};width:calc(${pos(f)} - ${pos(s)})"><i class="p" style="width:${Math.round(task.pct || 0)}%"></i></i>` + label(task, s, f);
      };
      const weightCell = task=>{ const v = task.summary ? task.wsum : Number(task.weight) || 0; return v > 0 ? fmtWeight(v) + '%' : ''; };
      const body = tasks.map(task=>`<tr class="${task.summary ? 'sum' : ''}${showCritical && task.critical && !task.summary ? ' cr' : ''}">
        <td class="n">${rowOf(task.uid)}</td><td>${esc(task.wbs)}</td>
        <td class="nm" style="padding-left:${4 + (task.level - 1) * 10}px" title="${esc(task.name)}">${!task.summary && task.milestone ? '◆ ' : ''}${esc(task.name)}</td>
        <td class="n">${task.span}</td><td>${task.start}</td><td>${task.finish}</td>
        <td class="n">${Math.round(task.pct || 0)}%</td><td class="n">${weightCell(task)}</td>
        <td class="c">${grid}${todayLine}${bar(task)}</td></tr>`).join('');
      const filtered = activeFilters().length ? ` · กรองอยู่ (${rows.length}/${model.tasks.length} แถว)` : '';
      const sorted = sortState ? ` · เรียงตาม ${(COLUMNS.find(c=>c.key === sortState.key) || {}).label} ${sortState.dir > 0 ? '▲' : '▼'}` : '';
      const html = `<h1>📊 ${esc(model.name)}</h1>
        <div class="meta"><span>เริ่ม <b>${esc(model.start)}</b> → เสร็จ <b>${esc(info.projectFinish)}</b></span><span>${esc(model.sourceFile || '')}</span>
        <span>พิมพ์เมื่อ ${esc(todayIso)}${userName() ? ' โดย ' + esc(userName()) : ''}${filtered}${sorted}</span>
        <span>■ <span style="color:#3B82F6">งาน</span> ■ <span style="color:#EF4444">Critical</span> ■ <span style="color:#1E2A3E">หัวข้อรวม</span> ◆ <span style="color:#7C3AED">Milestone</span>${showBaseline ? ' ▬ <span style="color:#9CA3AF">Baseline</span>' : ''} ┆ <span style="color:#DC2626">วันนี้</span></span></div>
        <table><colgroup><col style="width:30px"><col style="width:48px"><col style="width:240px"><col style="width:40px"><col style="width:74px"><col style="width:74px"><col style="width:40px"><col style="width:48px"><col></colgroup>
        <thead><tr><th>#</th><th>WBS</th><th>Task Name</th><th>วัน</th><th>Start</th><th>Finish</th><th>%</th><th>Weight</th>
        <th class="c hd">${labels.map(m=>`<span style="left:${pos(m.day)}">${m.label}</span>`).join('')}${grid}</th></tr></thead><tbody>${body}</tbody></table>`;
      const css = `
        table{table-layout:fixed;} td{height:17px;} td.n{text-align:right;} tr.sum td{font-weight:700;background:#F8FAFC;} tr.cr td.nm{color:#B91C1C;}
        td.c,th.c{position:relative;padding:0;overflow:hidden;} th.hd{height:18px;}
        th.hd span{position:absolute;top:3px;padding-left:2px;font-size:9px;font-weight:700;white-space:nowrap;}
        i{position:absolute;display:block;}
        i.g{top:0;bottom:0;border-left:1px solid #E5E7EB;} i.t{top:0;bottom:0;border-left:1.5px dashed #DC2626;z-index:3;}
        i.r{top:3px;height:9px;background:#3B82F6;border:1px solid #1D4ED8;border-radius:2px;min-width:2px;z-index:2;} i.r.crit{background:#EF4444;border-color:#B91C1C;}
        i.p{position:absolute;left:0;top:3px;height:2px;background:rgba(0,0,0,.5);}
        i.s{top:5px;height:5px;background:#1E2A3E;z-index:2;} i.s.crit{background:#991B1B;}
        i.m{top:3px;width:9px;height:9px;margin-left:-4px;background:#7C3AED;transform:rotate(45deg);z-index:2;} i.m.crit{background:#DC2626;}
        span.lb{position:absolute;top:1px;font-size:8.5px;line-height:14px;color:#1E2A3E;white-space:nowrap;z-index:3;} span.lb.lt{text-align:right;}
        i.b{top:13px;height:2px;background:#9CA3AF;z-index:1;}`;
      printDocument(model.name + ' - Gantt', html, css, context.paper || 'A3');
    }
    function exportXlsx(){
      const xlsx = context.xlsx;
      if(!xlsx){ toast('ไม่พบไลบรารี XLSX', true); return; }
      const rowOf = rowOfUid();
      const header = ['#','WBS','Task Name','Level','Duration (days)','Start','Finish','Predecessors','% Complete','Weight %','Total Float','Critical','Baseline Start','Baseline Finish','Notes'];
      const rows = model.tasks.map((task, index)=>[index + 1, task.wbs, '  '.repeat(task.level - 1) + task.name, task.level, task.span, task.start, task.finish,
        (task.preds || []).map(link=>formatPred(link, rowOf)).filter(Boolean).join(', '), Math.round(task.pct || 0),
        task.summary ? (task.wsum || '') : (Number(task.weight) > 0 ? Number(task.weight) : ''),
        task.float, task.critical ? 'Yes' : '', task.bStart || '', task.bFinish || '', task.notes || '']);
      const sheet = xlsx.utils.aoa_to_sheet([header].concat(rows));
      sheet['!cols'] = [6,10,60,6,10,12,12,18,10,10,10,8,12,12,30].map(wch=>({wch}));
      const book = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(book, sheet, 'Schedule');
      xlsx.writeFile(book, (model.name || 'schedule').replace(/[\\/:*?"<>|]+/g, '_') + '.xlsx');
    }

    // ---------- popover for a link ----------
    function closePopover(){ document.querySelectorAll('.msg-pop').forEach(el=>el.remove()); }
    function openLinkPopover(fromUid, toUid, clientX, clientY){
      closePopover();
      const succ = model.tasks[taskIndex(toUid)];
      const link = succ && (succ.preds || []).find(l=>l.uid === fromUid);
      if(!link) return;
      const pred = model.tasks[taskIndex(fromUid)];
      const pop = document.createElement('div');
      pop.className = 'msg-pop';
      pop.innerHTML = `<div style="font-weight:700;color:var(--charcoal);">${esc(pred.wbs + ' ' + pred.name)}<br>→ ${esc(succ.wbs + ' ' + succ.name)}</div>
        <label>ชนิด <select id="msgPopType">${['FS','SS','FF','SF'].map(t=>`<option value="${t}" ${t === link.type ? 'selected' : ''}>${t} — ${{FS:'Finish to Start',SS:'Start to Start',FF:'Finish to Finish',SF:'Start to Finish'}[t]}</option>`).join('')}</select></label>
        <label>Lag (วันทำงาน) <input type="number" id="msgPopLag" value="${link.lag || 0}" step="1"></label>
        <div class="row"><button class="btn btn-ghost" type="button" id="msgPopDel" style="color:var(--danger);border-color:#FECACA;">ลบลิงก์</button><button class="btn btn-ghost" type="button" id="msgPopCancel">ยกเลิก</button><button class="btn btn-ghost on" type="button" id="msgPopOk" style="background:var(--progress);border-color:var(--progress);color:#fff;">ตกลง</button></div>`;
      document.body.appendChild(pop);
      pop.style.left = Math.min(clientX + 8, window.innerWidth - pop.offsetWidth - 8) + 'px';
      pop.style.top = Math.min(clientY + 8, window.innerHeight - pop.offsetHeight - 8) + 'px';
      pop.querySelector('#msgPopCancel').addEventListener('click', closePopover);
      pop.querySelector('#msgPopDel').addEventListener('click', ()=>{
        closePopover();
        commit(()=>{ const t = model.tasks[taskIndex(toUid)]; t.preds = t.preds.filter(l=>l.uid !== fromUid); });
      });
      pop.querySelector('#msgPopOk').addEventListener('click', ()=>{
        const type = pop.querySelector('#msgPopType').value;
        const lag = Math.round(Number(pop.querySelector('#msgPopLag').value) || 0);
        closePopover();
        commit(()=>{ const l = model.tasks[taskIndex(toUid)].preds.find(x=>x.uid === fromUid); l.type = type; l.lag = lag; });
      });
      setTimeout(()=>document.addEventListener('pointerdown', function outside(event){
        if(!pop.contains(event.target)){ closePopover(); document.removeEventListener('pointerdown', outside, true); }
      }, true), 0);
    }

    // ---------- selection ----------
    function selectRow(uid, event){
      const rows = visibleRows().map(index=>model.tasks[index].uid);
      if(event && event.shiftKey && anchorUid != null && rows.includes(anchorUid)){
        const a = rows.indexOf(anchorUid), b = rows.indexOf(uid);
        selected = new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1));
      }else if(event && (event.ctrlKey || event.metaKey)){
        if(selected.has(uid)) selected.delete(uid); else selected.add(uid);
        anchorUid = uid;
      }else{
        selected = new Set([uid]); anchorUid = uid;
      }
      refreshSelection();
    }
    // Selection only toggles classes so the DOM under the pointer survives (native dblclick needs that).
    function refreshSelection(){
      container.querySelectorAll('.msg-left tr[data-uid]').forEach(tr=>tr.classList.toggle('sel', selected.has(Number(tr.dataset.uid))));
      const rows = visibleRows();
      container.querySelectorAll('.msg-row-bg').forEach((bg, r)=>bg.classList.toggle('sel', rows[r] !== undefined && selected.has(model.tasks[rows[r]].uid)));
      container.querySelectorAll('.msg-right [data-uid]').forEach(el=>el.classList.toggle('msg-sel-bar', selected.has(Number(el.dataset.uid))));
      drawProps();
    }
    function moveSelection(step){
      const rows = visibleRows().map(index=>model.tasks[index].uid);
      if(!rows.length) return;
      const current = anchorUid != null && rows.includes(anchorUid) ? rows.indexOf(anchorUid) : -1;
      const next = rows[Math.max(0, Math.min(rows.length - 1, current + step))];
      selected = new Set([next]); anchorUid = next; refreshSelection();
      const r = rows.indexOf(next);
      const left = container.querySelector('.msg-left');
      const top = r * ROW_H, viewTop = left.scrollTop, viewBottom = left.scrollTop + left.clientHeight - HEAD_H;
      if(top < viewTop) left.scrollTop = top;
      else if(top + ROW_H > viewBottom) left.scrollTop = top + ROW_H - (left.clientHeight - HEAD_H);
    }

    // ---------- chart dragging ----------
    let tip = null;
    function showTip(text, x, y){
      if(!tip){ tip = document.createElement('div'); tip.className = 'msg-tip'; document.body.appendChild(tip); }
      tip.textContent = text; tip.style.left = (x + 14) + 'px'; tip.style.top = (y + 14) + 'px';
    }
    function hideTip(){ if(tip){ tip.remove(); tip = null; } }

    function onChartPointerDown(event){
      if(event.button !== 0) return;
      const hit = event.target.closest('path.hit');
      if(hit){ openLinkPopover(Number(hit.dataset.from), Number(hit.dataset.to), event.clientX, event.clientY); return; }
      const el = event.target.closest('[data-uid]');
      if(!el) return;
      const uid = Number(el.dataset.uid);
      const task = model.tasks[taskIndex(uid)];
      if(!selected.has(uid) || event.ctrlKey || event.metaKey || event.shiftKey) selectRow(uid, event);
      if(task.summary || !el.dataset.bar) return;
      const right = container.querySelector('.msg-right');
      const barEl = right.querySelector(`[data-uid="${uid}"][data-bar]`);
      const dot = event.target.closest('.msg-dot');
      const mode = dot ? 'link' : event.target.closest('.rs') ? 'resize' : 'move';
      const startX = event.clientX;
      const cal = info.calendar;
      const g = geometry();
      const origLeft = parseFloat(barEl.style.left), origWidth = parseFloat(barEl.style.width || 0);
      const line = right.querySelector('#msgTempLink');
      const bodyRect = () => right.querySelector('.msg-body').getBoundingClientRect();
      let moved = false;
      event.preventDefault();
      barEl.setPointerCapture && barEl.setPointerCapture(event.pointerId);
      const onMove = ev=>{
        const dx = ev.clientX - startX;
        if(Math.abs(dx) > 2) moved = true;
        const deltaDays = Math.round(dx / ppd);
        if(mode === 'move'){
          barEl.style.left = (origLeft + deltaDays * ppd) + 'px';
          const newStart = toIso(cal.dayAt(cal.index(toDayNum(task.start) + deltaDays)));
          showTip('Start ' + newStart, ev.clientX, ev.clientY);
        }else if(mode === 'resize'){
          const finishDay = Math.max(toDayNum(task.start), toDayNum(task.finish) + deltaDays);
          barEl.style.width = Math.max(3, (finishDay + 1 - toDayNum(task.start)) * ppd) + 'px';
          showTip(cal.workdaysBetween(toDayNum(task.start), finishDay) + ' วัน · Finish ' + toIso(finishDay), ev.clientX, ev.clientY);
        }else{
          const rect = bodyRect();
          const r = g.rowPos.get(uid);
          const b = g.bar(task);
          const x1 = dot.dataset.end === 'S' ? b.x1 : b.x2;
          line.setAttribute('x1', x1); line.setAttribute('y1', r * ROW_H + ROW_H / 2);
          line.setAttribute('x2', ev.clientX - rect.left); line.setAttribute('y2', ev.clientY - rect.top);
          line.style.display = '';
        }
      };
      const onUp = ev=>{
        barEl.removeEventListener('pointermove', onMove);
        barEl.removeEventListener('pointerup', onUp);
        barEl.removeEventListener('pointercancel', onUp);
        hideTip();
        if(line) line.style.display = 'none';
        const deltaDays = Math.round((ev.clientX - startX) / ppd);
        if(mode === 'link'){
          const target = document.elementFromPoint(ev.clientX, ev.clientY);
          const targetEl = target && target.closest('.msg-right [data-uid]');
          const targetUid = targetEl ? Number(targetEl.dataset.uid) : null;
          if(targetUid == null || targetUid === uid){ draw(); return; }
          const rect = targetEl.getBoundingClientRect();
          const toEnd = ev.clientX < rect.left + rect.width / 2 ? 'S' : 'F';
          const type = (dot.dataset.end === 'F' ? 'F' : 'S') + toEnd;
          commit(()=>{
            const succ = model.tasks[taskIndex(targetUid)];
            succ.preds = (succ.preds || []).filter(l=>l.uid !== uid);
            succ.preds.push({uid, type, lag:0});
          });
          return;
        }
        if(!moved || !deltaDays){ draw(); return; }
        if(mode === 'move'){
          commit(()=>{
            const t = model.tasks[taskIndex(uid)];
            t.ctype = 4;
            t.cdate = toIso(cal.dayAt(cal.index(toDayNum(task.start) + deltaDays)));
          });
        }else{
          const finishDay = Math.max(toDayNum(task.start), toDayNum(task.finish) + deltaDays);
          commit(()=>{ model.tasks[taskIndex(uid)].dur = Math.max(1, cal.workdaysBetween(toDayNum(task.start), finishDay)); });
        }
      };
      barEl.addEventListener('pointermove', onMove);
      barEl.addEventListener('pointerup', onUp);
      barEl.addEventListener('pointercancel', onUp);
      void origWidth;
    }

    function bindShell(){
      const rootEl = container.querySelector('.msg-root');
      const left = container.querySelector('.msg-left');
      const right = container.querySelector('.msg-right');
      let syncing = false;
      left.addEventListener('scroll', ()=>{ if(syncing){ syncing = false; return; } if(right.scrollTop !== left.scrollTop){ syncing = true; right.scrollTop = left.scrollTop; } });
      right.addEventListener('scroll', ()=>{ if(syncing){ syncing = false; return; } if(left.scrollTop !== right.scrollTop){ syncing = true; left.scrollTop = right.scrollTop; } });
      right.addEventListener('wheel', event=>{
        if(!model || !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        zoom(event.deltaY < 0 ? 1.2 : 1 / 1.2, event.clientX);
      }, {passive:false});
      right.addEventListener('pointerdown', event=>{ if(model) onChartPointerDown(event); });
      right.addEventListener('dblclick', event=>{
        const el = event.target.closest('[data-uid]');
        if(el && model){ startEdit(Number(el.dataset.uid), 'name'); }
      });

      const splitter = container.querySelector('.msg-splitter');
      splitter.addEventListener('pointerdown', event=>{
        const startX = event.clientX, startW = left.offsetWidth;
        splitter.setPointerCapture(event.pointerId);
        const move = ev=>{ leftWidth = Math.max(160, Math.min(container.clientWidth - 200, startW + ev.clientX - startX)); left.style.width = leftWidth + 'px'; };
        const up = ()=>{ splitter.removeEventListener('pointermove', move); splitter.removeEventListener('pointerup', up); };
        splitter.addEventListener('pointermove', move);
        splitter.addEventListener('pointerup', up);
      });

      left.addEventListener('click', event=>{
        const sortEl = event.target.closest('[data-sort]');
        if(sortEl && model){
          const key = sortEl.dataset.sort;
          if(key === 'row') sortState = null;
          else if(!sortState || sortState.key !== key) sortState = {key, dir:1};
          else sortState = sortState.dir > 0 ? {key, dir:-1} : null;
          draw(); return;
        }
        if(!model || event.target.closest('thead')) return;
        const fold = event.target.closest('[data-fold]');
        if(fold){
          const task = model.tasks[taskIndex(Number(fold.dataset.fold))];
          task.collapsed = !task.collapsed;
          draw(); return;
        }
        const tr = event.target.closest('tr[data-uid]');
        if(tr && !event.target.closest('input')) selectRow(Number(tr.dataset.uid), event);
        rootEl.focus({preventScroll:true});
      });
      left.addEventListener('dblclick', event=>{
        const handle = event.target.closest('[data-rs]');
        if(handle){
          delete colWidths[handle.dataset.rs];
          try{ localStorage.setItem(COLS_KEY, JSON.stringify(colWidths)); }catch(e){}
          draw(); return;
        }
        const td = event.target.closest('td[data-field]');
        const tr = event.target.closest('tr[data-uid]');
        if(td && tr && td.dataset.field && model) startEdit(Number(tr.dataset.uid), td.dataset.field);
      });

      // Header filters: the table is re-rendered on each keystroke, so focus and caret are restored afterwards.
      left.addEventListener('input', event=>{
        const input = event.target.closest('input[data-filter]');
        if(!input || !model) return;
        const key = input.dataset.filter, caret = input.selectionStart;
        filters[key] = input.value;
        draw();
        const again = left.querySelector(`input[data-filter="${key}"]`);
        if(again){ again.focus({preventScroll:true}); try{ again.setSelectionRange(caret, caret); }catch(e){} }
      });
      left.addEventListener('keydown', event=>{
        const input = event.target.closest('input[data-filter]');
        if(input && event.key === 'Escape' && input.value){
          event.preventDefault();
          input.value = ''; input.dispatchEvent(new Event('input', {bubbles:true}));
        }
      });

      // Column resize: drag the right edge of a header cell; widths persist per browser.
      left.addEventListener('pointerdown', event=>{
        const handle = event.target.closest('[data-rs]');
        if(!handle) return;
        event.preventDefault();
        const key = handle.dataset.rs;
        const column = COLUMNS.find(c=>c.key === key);
        const col = left.querySelector(`col[data-col="${key}"]`);
        const table = left.querySelector('table.msg-table');
        const startX = event.clientX, startW = widthOf(column);
        handle.classList.add('drag');
        handle.setPointerCapture(event.pointerId);
        const move = ev=>{
          colWidths[key] = Math.max(30, Math.round(startW + ev.clientX - startX));
          col.style.width = colWidths[key] + 'px';
          table.style.width = tableWidth() + 'px';
        };
        const up = ()=>{
          handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
          handle.classList.remove('drag');
          try{ localStorage.setItem(COLS_KEY, JSON.stringify(colWidths)); }catch(e){}
          drawLocalStore();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });

      container.querySelector('#msgFile').addEventListener('change', async event=>{
        const file = event.target.files[0];
        event.target.value = '';
        if(!file) return;
        if(model && !confirm('นำเข้าไฟล์ใหม่จะแทนที่แผนงานปัจจุบันทั้งหมด (สามารถกด ↶ เพื่อย้อนกลับได้ก่อนบันทึก) ต้องการทำต่อหรือไม่?')) return;
        try{
          const previous = model ? snapshot() : null;
          importXmlText(await file.text(), file.name);
          if(previous){ undoStack = [previous]; draw(); }
        }catch(error){ toast('นำเข้าไม่สำเร็จ: ' + error.message, true); }
      });

      container.querySelector('.msg-toolbar').addEventListener('click', event=>{
        const button = event.target.closest('button');
        if(!button || button.disabled) return;
        if(button.dataset.scale){ ppd = SCALES[button.dataset.scale]; draw(); return; }
        const act = button.dataset.act;
        if(act === 'sample'){
          if(model && !confirm('โหลดไฟล์ ' + (context.defaultFile || 'Work schedule_041226.xml') + ' มาแทนที่แผนงานปัจจุบันหรือไม่?')) return;
          loadSampleFile(); return;
        }
        if(!model) return;
        if(act === 'save') save();
        else if(act === 'exportXml') exportXml();
        else if(act === 'exportXlsx') exportXlsx();
        else if(act === 'print') printGantt();
        else if(act === 'undo') undo();
        else if(act === 'redo') redo();
        else if(act === 'addTask') addTask(false);
        else if(act === 'addMilestone') addTask(true);
        else if(act === 'delete') deleteSelected();
        else if(act === 'indent') indent(1);
        else if(act === 'outdent') indent(-1);
        else if(act === 'moveUp') moveRows(-1);
        else if(act === 'moveDown') moveRows(1);
        else if(act === 'link') linkSelected();
        else if(act === 'unlink') unlinkSelected();
        else if(act === 'fit') fitToWidth();
        else if(act === 'today'){
          const {from} = chartRange();
          const today = toDayNum(context.todayISO ? context.todayISO() : toIso(Math.floor(Date.now() / DAY_MS)));
          right.scrollLeft = Math.max(0, (today - from) * ppd - right.clientWidth / 3);
        }
        else if(act === 'critical'){ showCritical = !showCritical; draw(); }
        else if(act === 'network') openNetwork();
        else if(act === 'baseline'){ showBaseline = !showBaseline; draw(); }
        else if(act === 'saveBaseline') setBaseline();
        else if(act === 'calendar') openCalendarDialog();
        else if(act === 'expand' || act === 'collapse'){ model.tasks.forEach(task=>{ if(task.summary) task.collapsed = act === 'collapse'; }); draw(); }
        else if(act === 'clearFilter'){ filters = {}; sortState = null; draw(); }
      });

      rootEl.addEventListener('keydown', event=>{
        if(!model || editing || event.target.closest('input,select,textarea')) return;
        const key = event.key;
        if((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'z'){ event.preventDefault(); event.shiftKey ? redo() : undo(); return; }
        if((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'y'){ event.preventDefault(); redo(); return; }
        if((event.ctrlKey || event.metaKey) && key.toLowerCase() === 's'){ event.preventDefault(); save(); return; }
        if((key === 'ArrowDown' || key === 'ArrowUp') && event.altKey){
          event.preventDefault();
          if(sortState) toast('ยกเลิกการ Sort ก่อน (คลิกหัวคอลัมน์ #) จึงจะย้าย Task ได้', true); else moveRows(key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if(key === 'ArrowDown' || key === 'ArrowUp'){ event.preventDefault(); moveSelection(key === 'ArrowDown' ? 1 : -1); return; }
        if(key === 'Insert'){ event.preventDefault(); addTask(event.shiftKey); return; }
        if(key === 'Delete'){ event.preventDefault(); deleteSelected(); return; }
        if(key === 'Tab' && selected.size){ event.preventDefault(); indent(event.shiftKey ? -1 : 1); return; }
        if(key === 'F2' && selected.size === 1){ event.preventDefault(); startEdit([...selected][0], 'name'); }
      });
    }

    const beforeUnload = event=>{
      if(destroyed || (rootRef && !container.contains(rootRef))){ window.removeEventListener('beforeunload', beforeUnload); return; }
      if(dirty){ event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);

    async function init(){
      container.innerHTML = '<div class="dash-empty">กำลังโหลดแผนงาน (Gantt)...</div>';
      const record = await loadServer();
      let draft = null;
      try{ draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); }catch(e){}
      container.innerHTML = '';
      if(draft && draft.model && (!record || !record.updated_at || draft.savedAt > record.updated_at) &&
        confirm('พบแผนงานฉบับร่างที่ยังไม่ได้บันทึก (' + String(draft.savedAt).slice(0,16).replace('T',' ') + ') ต้องการเปิดฉบับร่างนี้หรือไม่?\n(กด Cancel เพื่อเปิดฉบับที่บันทึกไว้ในระบบ)')){
        loadModel(draft.model, {dirty:true});
        return;
      }
      if(record && record.data && Array.isArray(record.data.tasks)){
        lastSaved = record.updated_at;
        loadModel(record.data);
        try{ localStorage.removeItem(DRAFT_KEY); }catch(e){}
        return;
      }
      if(draft && draft.model){ loadModel(draft.model, {dirty:true}); return; }
      draw();
    }
    return init();
  }

  root.MsProjectGantt = Object.assign({render}, core);
  if(typeof module !== 'undefined' && module.exports) module.exports = root.MsProjectGantt;
})(typeof globalThis !== 'undefined' ? globalThis : this);
