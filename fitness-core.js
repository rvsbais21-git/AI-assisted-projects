(function(root,factory){
  const api=factory();
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(root)root.PURGATORY_FITNESS_CORE=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  function stable(value){
    if(value===undefined)return 'undefined';
    if(value===null||typeof value!=='object')return JSON.stringify(value);
    if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
    return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  }
  const same=(a,b)=>stable(a)===stable(b);
  function mergeByIdThreeWay(local,remote,base){
    if(!Array.isArray(local)||!Array.isArray(remote)||!Array.isArray(base))return null;
    const key=x=>x&&typeof x.id==='string'&&x.id.length?x.id:null;
    const toMap=array=>{
      const map=new Map();
      for(const item of array){const id=key(item);if(!id||map.has(id))return null;map.set(id,item)}
      return map;
    };
    const lm=toMap(local),rm=toMap(remote),bm=toMap(base);
    if(!lm||!rm||!bm)return null;
    const keys=new Set([...lm.keys(),...rm.keys(),...bm.keys()]),out=[];
    for(const id of keys){
      const l=lm.get(id),r=rm.get(id),b=bm.get(id);
      if(same(l,r)){if(l!==undefined)out.push(l);continue}
      if(b===undefined){if(l===undefined)out.push(r);else if(r===undefined)out.push(l);else return null;continue}
      if(l===undefined){if(same(r,b))continue;return null}
      if(r===undefined){if(same(l,b))continue;return null}
      if(same(l,b)){out.push(r);continue}
      if(same(r,b)){out.push(l);continue}
      return null;
    }
    return out;
  }
  function mergeDailyThreeWay(local,remote,base){
    if(!local||!remote||!base||typeof local!=='object'||typeof remote!=='object'||typeof base!=='object')return null;
    const out={},days=new Set([...Object.keys(local),...Object.keys(remote),...Object.keys(base)]);
    for(const day of days){
      const l=local[day]||{},r=remote[day]||{},b=base[day]||{},record={},fields=new Set([...Object.keys(l),...Object.keys(r),...Object.keys(b)]);
      for(const field of fields){
        const lv=Object.prototype.hasOwnProperty.call(l,field)?l[field]:undefined;
        const rv=Object.prototype.hasOwnProperty.call(r,field)?r[field]:undefined;
        const bv=Object.prototype.hasOwnProperty.call(b,field)?b[field]:undefined;
        let value;
        if(same(lv,rv))value=lv;
        else if(same(lv,bv))value=rv;
        else if(same(rv,bv))value=lv;
        else return null;
        if(value!==undefined)record[field]=value;
      }
      if(Object.keys(record).length)out[day]=record;
    }
    return out;
  }
  function activeAwards(ledger){
    const events=Array.isArray(ledger)?ledger:[];
    const validSlots=new Set(['push-a','pull-a','legs','upper-b','main-run']);
    const reversedIds=new Set(events.filter(x=>x&&x.type==='reversal'&&typeof x.awardId==='string').map(x=>x.awardId));
    const reversedSlots=new Set(events.filter(x=>x&&x.type==='reversal'&&x.week&&x.slot).map(x=>String(x.week)+'|'+String(x.slot)));
    const groups=new Map();
    for(const award of events.filter(x=>x&&x.type==='award'&&typeof x.id==='string'&&typeof x.week==='string'&&validSlots.has(x.slot)&&Number(x.xp)===120&&!reversedIds.has(x.id)&&!reversedSlots.has(String(x.week)+'|'+String(x.slot)))){
      const key=String(award.week)+'|'+String(award.slot),prior=groups.get(key);
      if(!prior||String(award.id)<String(prior.id))groups.set(key,award);
    }
    return [...groups.values()].sort((a,b)=>String(a.week).localeCompare(String(b.week))||String(a.slot).localeCompare(String(b.slot)));
  }
  function nextAwardRevision(ledger,week,slot){
    return (Array.isArray(ledger)?ledger:[]).filter(x=>x&&x.type==='award'&&x.week===week&&x.slot===slot).length+1;
  }
  function qualifiesRun(input){
    const distance=Number(input&&input.distanceKm),duration=Number(input&&input.durationMinutes);
    return Boolean(input&&input.conversational===true&&Number.isFinite(distance)&&distance>0&&Number.isFinite(duration)&&duration>=17);
  }
  function qualifiesSlot(input){
    if(!input)return false;
    if(input.isRun)return input.slotId==='main-run'&&qualifiesRun(input);
    return Boolean(input.primaryComplete&&Number.isFinite(Number(input.completedSets))&&Number(input.completedSets)>=Number(input.requiredSets));
  }
  function hasActiveSlotCollision(sessions){
    const seen=new Set();
    for(const s of (Array.isArray(sessions)?sessions:[])){
      if(!s||s.invalidated)continue;
      const key=String(s.week)+'|'+String(s.slot);
      if(seen.has(key))return true;
      seen.add(key);
    }
    return false;
  }
  function isValidPastDate(value,today){
    if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
    const d=new Date(value+'T00:00:00Z');
    return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===value&&value<=today;
  }
  function validateAssessment(a,today){
    if(!a||!isValidPastDate(a.date,today))return 'Assessment date must be valid and cannot be in the future.';
    const integer=(v,max)=>Number.isInteger(v)&&v>=0&&v<=max;
    if(!integer(a.pullups,100)||!integer(a.pushups,150)||!integer(a.pressReps,100)||!integer(a.split,100))return 'Rep counts must be whole numbers within the allowed ranges.';
    if(!Number.isFinite(a.pressLoad)||a.pressLoad<=0||a.pressLoad>200)return 'Press load must be greater than zero and no more than 200 kg per hand.';
    if(!Number.isFinite(a.splitLoad)||a.splitLoad<0||a.splitLoad>200)return 'Split-squat load must be between 0 and 200 kg per hand.';
    if(a.pressMethod!==undefined&&!['rep-test','e1rm'].includes(a.pressMethod))return 'Unknown press scoring method.';
    return null;
  }
  return {stable,same,mergeByIdThreeWay,mergeDailyThreeWay,activeAwards,nextAwardRevision,qualifiesRun,qualifiesSlot,hasActiveSlotCollision,isValidPastDate,validateAssessment};
});