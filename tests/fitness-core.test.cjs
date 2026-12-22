const test=require('node:test');
const assert=require('node:assert/strict');
const core=require('../fitness-core.js');

const validAssessment={date:'2026-12-22',pullups:1,pushups:1,pressReps:1,pressLoad:10,split:1,splitLoad:10};

test('run qualification requires distance, duration and conversational pace',()=>{
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:17,conversational:true}),true);
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:16.99,conversational:true}),false);
 assert.equal(core.qualifiesRun({distanceKm:0,durationMinutes:30,conversational:true}),false);
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:30,conversational:false}),false);
 assert.equal(core.qualifiesRun({distanceKm:2,durationMinutes:30,conversational:true}),true);
});
test('main run XP uses the same run qualification; optional run never qualifies for XP',()=>{
 const base={distanceKm:3,durationMinutes:25,conversational:true,isRun:true,primaryComplete:true,completedSets:0,requiredSets:0};
 assert.equal(core.qualifiesSlot({...base,slotId:'main-run'}),true);
 assert.equal(core.qualifiesSlot({...base,slotId:'optional-run'}),false);
 assert.equal(core.qualifiesSlot({...base,slotId:'main-run',distanceKm:0}),false);
 assert.equal(core.qualifiesSlot({...base,slotId:'main-run',durationMinutes:16}),false);
});
test('XP ledger ignores unknown slots, malformed values and awards outside the configured 120 XP slots',()=>{
 const ledger=[
  {id:'a',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'b',type:'award',week:'2026-12-21',slot:'optional-run',xp:120},
  {id:'c',type:'award',week:'2026-12-21',slot:'push-a',xp:999},
  {id:'d',type:'award',week:'2026-12-21',slot:'invented-slot',xp:120},
  {id:'e',type:'award',week:'2026-12-21',slot:'pull-a',xp:120}
 ];
 assert.deepEqual(core.activeAwards(ledger).map(x=>x.id),['e','a']);
});
test('reversals exclude awards and corrected re-awards can count after a complete slot reversal',()=>{
 const ledger=[
  {id:'a',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'b',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'ra',type:'reversal',awardId:'a',week:'2026-12-21',slot:'push-a',xp:0},
  {id:'rb',type:'reversal',awardId:'b',week:'2026-12-21',slot:'push-a',xp:0},
  {id:'c',type:'award',week:'2026-12-21',slot:'push-a',xp:120}
 ];
 assert.deepEqual(core.activeAwards(ledger).map(x=>x.id),['c']);
});
test('duplicate weekly slot awards collapse to one active award for XP calculation',()=>{
 const ledger=[
  {id:'z',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'a',type:'award',week:'2026-12-21',slot:'push-a',xp:120},
  {id:'b',type:'award',week:'2026-12-21',slot:'pull-a',xp:120}
 ];
 assert.deepEqual(core.activeAwards(ledger).map(x=>x.id),['b','a']);
 assert.equal(core.activeAwards(ledger).reduce((sum,x)=>sum+x.xp,0),240);
});
test('three-way record merge preserves independent additions and rejects same-id conflicts',()=>{
 const base=[{id:'old',v:1}],local=[{id:'old',v:1},{id:'a',v:1}],remote=[{id:'old',v:1},{id:'b',v:1}];
 assert.deepEqual(core.mergeByIdThreeWay(local,remote,base),[{id:'old',v:1},{id:'a',v:1},{id:'b',v:1}]);
 assert.equal(core.mergeByIdThreeWay([{id:'old',v:2}], [{id:'old',v:3}], base),null);
 assert.equal(core.mergeByIdThreeWay([{id:'x',v:1},{id:'x',v:2}],[],[]),null);
 assert.deepEqual(core.mergeByIdThreeWay([{id:'x',v:1}],[],[]),[{id:'x',v:1}]);
});
test('three-way daily merge handles independent fields and nulls, rejects same-field conflict',()=>{
 const base={d:{sleep:7,weight:70}};
 assert.deepEqual(core.mergeDailyThreeWay({d:{sleep:8,weight:70}},{d:{sleep:7,weight:71}},base),{d:{sleep:8,weight:71}});
 assert.deepEqual(core.mergeDailyThreeWay({d:{sleep:null,weight:70}},{d:{sleep:7,weight:70}},base),{d:{sleep:null,weight:70}});
 assert.equal(core.mergeDailyThreeWay({d:{sleep:8}},{d:{sleep:6}},base),null);
 assert.equal(core.mergeDailyThreeWay({d:{}},{d:{sleep:8}},base),null);
});
test('same-week active sessions conflict instead of creating duplicate slot completions',()=>{
 assert.equal(core.hasActiveSlotCollision([{week:'w',slot:'push-a',invalidated:false},{week:'w',slot:'push-a',invalidated:false}]),true);
 assert.equal(core.hasActiveSlotCollision([{week:'w',slot:'push-a',invalidated:true},{week:'w',slot:'push-a',invalidated:false}]),false);
});
test('assessment validation rejects future dates, fractional reps and invalid load',()=>{
 assert.match(core.validateAssessment({...validAssessment,date:'2099-01-01'},'2026-12-22'),/future/);
 assert.match(core.validateAssessment({...validAssessment,pullups:1.5},'2026-12-22'),/whole numbers/);
 assert.match(core.validateAssessment({...validAssessment,pressLoad:0},'2026-12-22'),/greater than zero/);
 assert.match(core.validateAssessment({...validAssessment,splitLoad:201},'2026-12-22'),/between 0 and 200/);
 assert.equal(core.validateAssessment(validAssessment,'2026-12-22'),null);
});
test('past-date validation rejects impossible and future dates',()=>{
 assert.equal(core.isValidPastDate('2026-02-29','2026-12-22'),false);
 assert.equal(core.isValidPastDate('2027-01-01','2026-12-22'),false);
 assert.equal(core.isValidPastDate('2026-12-22','2026-12-22'),true);
});
