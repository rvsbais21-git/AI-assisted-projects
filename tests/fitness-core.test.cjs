const test=require('node:test');
const assert=require('node:assert/strict');
const core=require('../fitness-core.js');

test('run qualification requires distance, duration and conversational pace',()=>{
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:17,conversational:true}),true);
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:16.99,conversational:true}),false);
 assert.equal(core.qualifiesRun({distanceKm:0,durationMinutes:30,conversational:true}),false);
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:30,conversational:false}),false);
});
test('main run XP uses the same run qualification; optional run never qualifies for XP',()=>{
 const base={distanceKm:3,durationMinutes:25,conversational:true,isRun:true,primaryComplete:true,completedSets:0,requiredSets:0};
 assert.equal(core.qualifiesSlot({...base,slotId:'main-run'}),true);
 assert.equal(core.qualifiesSlot({...base,slotId:'optional-run'}),false);
 assert.equal(core.qualifiesSlot({...base,slotId:'main-run',distanceKm:0}),false);
});
test('active awards collapse duplicate weekly slot awards and exclude reversals',()=>{
 const ledger=[
  {id:'z',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'a',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'b',type:'award',week:'2026-12-21',slot:'pull-a',xp:120},
  {id:'rev',type:'reversal',awardId:'a',xp:0}
 ];
 assert.deepEqual(core.activeAwards(ledger).map(x=>x.id),['z','b']);
});
test('three-way record merge preserves independent additions and rejects same-id conflicts',()=>{
 const base=[{id:'old',v:1}],local=[{id:'old',v:1},{id:'a',v:1}],remote=[{id:'old',v:1},{id:'b',v:1}];
 assert.deepEqual(core.mergeByIdThreeWay(local,remote,base),[{id:'old',v:1},{id:'a',v:1},{id:'b',v:1}]);
 assert.equal(core.mergeByIdThreeWay([{id:'old',v:2}], [{id:'old',v:3}], base),null);
});
test('three-way daily merge handles independent fields and nulls, rejects same-field conflict',()=>{
 const base={d:{sleep:7,weight:70}};
 assert.deepEqual(core.mergeDailyThreeWay({d:{sleep:8,weight:70}},{d:{sleep:7,weight:71}},base),{d:{sleep:8,weight:71}});
 assert.deepEqual(core.mergeDailyThreeWay({d:{sleep:null,weight:70}},{d:{sleep:7,weight:70}},base),{d:{sleep:null,weight:70}});
 assert.equal(core.mergeDailyThreeWay({d:{sleep:8}},{d:{sleep:6}},base),null);
});
test('same-week active sessions conflict instead of creating duplicate slot completions',()=>{
 assert.equal(core.hasActiveSlotCollision([{week:'w',slot:'push-a',invalidated:false},{week:'w',slot:'push-a',invalidated:false}]),true);
 assert.equal(core.hasActiveSlotCollision([{week:'w',slot:'push-a',invalidated:true},{week:'w',slot:'push-a',invalidated:false}]),false);
});
test('assessment validation rejects future dates, fractional reps and invalid load',()=>{
 assert.match(core.validateAssessment({date:'2099-01-01',pullups:1,pushups:1,pressReps:1,pressLoad:10,split:1,splitLoad:10},'2026-12-22'),/future/);
 assert.match(core.validateAssessment({date:'2026-12-22',pullups:1.5,pushups:1,pressReps:1,pressLoad:10,split:1,splitLoad:10},'2026-12-22'),/whole numbers/);
 assert.equal(core.validateAssessment({date:'2026-12-22',pullups:1,pushups:1,pressReps:1,pressLoad:10,split:1,splitLoad:10},'2026-12-22'),null);
});
