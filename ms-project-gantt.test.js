const {test} = require('node:test');
const assert = require('node:assert/strict');
const {schedule, networkDiagram} = require('./ms-project-gantt.js');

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
