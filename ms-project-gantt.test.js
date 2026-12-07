const {test} = require('node:test');
const assert = require('node:assert/strict');
const {schedule, networkDiagram, layoutNetwork} = require('./ms-project-gantt.js');

const task = (uid, dur, extra = {}) => ({uid, name:`Task ${uid}`, level:1, dur, pct:0, ctype:0, preds:[], ...extra});
const project = tasks => ({
  start:'2027-01-04',
  calendar:{workWeek:[false,true,true,true,true,true,false], holidays:[{from:'2027-01-06', to:'2027-01-06'}]},
  tasks
});
const link = (uid, type = 'FS', lag = 0) => ({uid, type, lag});

test('network uses working-day CPM values and identifies only driving critical links', ()=>{
  const model = project([
    task(1, 2), task(2, 2, {preds:[link(1)]}), task(3, 1, {preds:[link(1)]}),
    task(4, 1, {preds:[link(2), link(3)]})
  ]);
  const info = schedule(model), graph = networkDiagram(model, info);
  assert.deepEqual(info.earlyStart, [0,2,2,4]);
  assert.deepEqual(info.earlyFinish, [2,4,3,5]);
  assert.deepEqual(info.lateStart, [0,2,3,4]);
  assert.deepEqual(info.lateFinish, [2,4,4,5]);
  assert.equal(model.tasks[0].finish, '2027-01-05');
  assert.equal(model.tasks[1].start, '2027-01-07');
  assert.deepEqual(graph.links.filter(edge=>edge.critical).map(edge=>[edge.from, edge.to]), [[0,1],[1,3]]);
  assert.deepEqual(graph.nodes.map(i=>graph.depth.get(i)), [0,1,1,2]);
});

test('ALAP displays early dates independently of scheduled dates', ()=>{
  const model = project([task(1, 2, {ctype:1}), task(2, 5)]);
  const info = schedule(model);
  assert.deepEqual([info.earlyStart[0], info.earlyFinish[0], info.lateStart[0], info.lateFinish[0]], [0,2,3,5]);
  assert.equal(model.tasks[0].float, 3);
  assert.notEqual(model.tasks[0].start, model.start);
});

test('driving link detection respects relationship type and lag', ()=>{
  for(const [type, lag, successorDuration] of [['FS',1,2], ['SS',1,3], ['FF',1,3], ['SF',3,2]]){
    const model = project([task(1, 2), task(2, successorDuration, {preds:[link(1,type,lag)]})]);
    const info = schedule(model), edge = networkDiagram(model, info).links[0];
    assert.equal(edge.critical, true, type);
    assert.equal(edge.type, type);
    assert.equal(edge.lag, lag);
  }
  const model = project([
    task(1, 2, {ctype:2, cdate:'2027-01-04'}),
    task(2, 2, {ctype:2, cdate:'2027-01-11', preds:[link(1)]})
  ]);
  const graph = networkDiagram(model, schedule(model));
  assert.equal(model.tasks.every(t=>t.critical), true);
  assert.equal(graph.links[0].critical, false);
});

test('missing predecessors and cycles, including zero-duration cycles, prevent analysis', ()=>{
  const missing = project([task(1, 1, {preds:[link(99)]})]);
  assert.deepEqual(networkDiagram(missing, schedule(missing)).missing, [{to:0, uid:99}]);
  const cyclic = project([task(1, 0, {preds:[link(2)]}), task(2, 0, {preds:[link(1)]})]);
  assert.equal(networkDiagram(cyclic, schedule(cyclic)).loop, true);
  const self = project([task(1, 0, {preds:[link(1)]})]);
  assert.equal(networkDiagram(self, schedule(self)).loop, true);
});

test('summary dependencies are represented explicitly without marking them critical', ()=>{
  const model = project([task(1, 1), task(2, 2, {level:2}), task(3, 1, {preds:[link(1)]})]);
  const graph = networkDiagram(model, schedule(model));
  assert.equal(graph.hasSummaryLinks, true);
  assert.deepEqual(graph.nodes, [0,1,2]);
  assert.equal(graph.links[0].critical, false);
});

test('network separates overlapping vertical links and expands crowded columns', ()=>{
  const model = project([task(1, 1), ...Array.from({length:20}, (_, i)=>
    task(i + 2, i === 19 ? 2 : 1, {preds:[link(1)]}))]);
  const graph = networkDiagram(model, schedule(model));
  const layout = layoutNetwork(graph);
  const vertical = layout.routes.filter(route=>route.y1 !== route.y2);
  assert.equal(vertical.length, 19);
  assert.equal(new Set(vertical.map(route=>route.mid)).size, vertical.length);
  assert.ok(layout.positions.get(1).x - layout.positions.get(0).x > 290);
  for(const route of layout.routes){
    const from = layout.positions.get(route.link.from), to = layout.positions.get(route.link.to);
    assert.ok(route.mid > from.x + 200 && route.mid < to.x);
    assert.equal(route.path, `M${from.x + 200} ${route.y1} H${route.mid} V${route.y2} H${to.x}`);
  }
});

test('vertical routes in a gap reuse lanes only when their intervals do not touch', ()=>{
  const graph = {
    nodes:[0,1,2,3,4,5,6,7,8],
    depth:new Map([[0,0],[1,0],[2,0],[3,0],[4,1],[5,1],[6,1],[7,1],[8,2]]),
    links:[{from:0,to:5},{from:1,to:7},{from:3,to:6},{from:3,to:8},{from:4,to:8}]
  };
  const layout = layoutNetwork(graph);
  const vertical = layout.routes.filter(route=>route.y1 !== route.y2);
  for(let i = 0; i < vertical.length; i++){
    for(let j = i + 1; j < vertical.length; j++){
      const a = vertical[i], b = vertical[j];
      if(Math.max(Math.min(a.y1,a.y2), Math.min(b.y1,b.y2)) <= Math.min(Math.max(a.y1,a.y2), Math.max(b.y1,b.y2))){
        assert.ok(Math.abs(a.mid - b.mid) >= 10);
      }
    }
  }
  assert.equal(layout.routes.length, graph.links.length);
});

test('horizontal segments stay separate for fan-out, fan-in, and links across columns', ()=>{
  const graph = {
    nodes:[0,1,2,3,4,5],
    depth:new Map([[0,0],[1,0],[2,1],[3,1],[4,2],[5,2]]),
    links:[{from:0,to:2},{from:0,to:3},{from:0,to:4},{from:1,to:4},
      {from:2,to:4},{from:3,to:4},{from:2,to:5}]
  };
  const {positions, routes} = layoutNetwork(graph);
  const horizontal = routes.flatMap(route=>[
    {route, y:route.y1, start:positions.get(route.link.from).x + 200, end:route.mid},
    {route, y:route.y2, start:route.mid, end:positions.get(route.link.to).x}
  ]);
  for(let i = 0; i < horizontal.length; i++){
    for(let j = i + 1; j < horizontal.length; j++){
      const a = horizontal[i], b = horizontal[j];
      if(a.route !== b.route && Math.max(a.start, b.start) <= Math.min(a.end, b.end)){
        assert.ok(Math.abs(a.y - b.y) >= 10, 'overlapping horizontal segments need distinct tracks');
      }
    }
  }
  for(const route of routes){
    const from = positions.get(route.link.from), to = positions.get(route.link.to);
    assert.ok(route.y1 > from.y && route.y1 < from.y + from.height);
    assert.ok(route.y2 > to.y && route.y2 < to.y + to.height);
  }
});

test('crowded connection points expand their row and preserve distinct ports', ()=>{
  const model = project([task(1, 1), ...Array.from({length:20}, (_, i)=>task(i + 2, 1, {preds:[link(1)]}))]);
  const {positions, routes} = layoutNetwork(networkDiagram(model, schedule(model)));
  assert.equal(new Set(routes.map(route=>route.y1)).size, 20);
  assert.ok(positions.get(0).height > 112);
  assert.ok(routes.every(route=>route.y1 > positions.get(0).y && route.y1 < positions.get(0).y + positions.get(0).height));
  const converging = project([...Array.from({length:20}, (_, i)=>task(i + 1, 1)),
    task(21, 1, {preds:Array.from({length:20}, (_, i)=>link(i + 1))})]);
  const incoming = layoutNetwork(networkDiagram(converging, schedule(converging)));
  assert.equal(new Set(incoming.routes.map(route=>route.y2)).size, 20);
  assert.ok(incoming.positions.get(20).height > 112);
  const alone = project([task(1, 1)]);
  assert.equal(layoutNetwork(networkDiagram(alone, schedule(alone))).routes.length, 0);
});
