'use strict';
const assert=require('node:assert/strict');
const {StartupController}=require('../startup/controller.cjs');
function app(key='new',overrides={}) {
  const value={key,pid:20,launchedAt:99500,finishedLaunching:true,argumentsKnown:true,plainLaunch:true,debugPort:null,...overrides};
  return {...value,launchDeadline:Math.floor(value.launchedAt)+30000};
}
async function scenario({baseline=[],fresh=[app()],snapshot={},quit=true,exit=true,launch=true,failReceipt=false,lastAttemptAt=0,onSleep,onLaunch,portInUse=false,foreground=20}={},verify) {
  let now=98000, calls=[], records=[], apps=baseline, input='1', frontmost=foreground;
  const quitDeadlines=[];
  const adapter={
    snapshot:async()=>({apps,sampledAt:now,frontmostPid:frontmost,inputStamp:input,inputIdleMs:10000,...snapshot}),
    portInUse:async()=>portInUse,
    record:async(event,details)=>{records.push(event);if(event==='attempt'&&failReceipt)throw Error('disk full');},
    quit:async(a,stamp,deadline)=>{calls.push('quit');quitDeadlines.push(deadline);if(exit&&quit){apps=[];frontmost=30;}return {accepted:quit};},
    launch:async()=>{calls.push('launch');apps=[app('replacement',{debugPort:'39222'})];onLaunch?.();return {launched:launch,key:'replacement',pid:21};},
    show:async(a,stamp,front)=>{if(input!==stamp||frontmost!==front)return {shown:false};calls.push('show');return {shown:true};}
  };
  const control=new StartupController(adapter,{now:()=>now,sleep:async ms=>{now+=ms;onSleep?.({setApps:v=>apps=v,setInput:v=>input=v,stop:()=>control.stop()});},lastAttemptAt});
  await control.tick();now=100000;apps=fresh;await control.tick();
  await verify({calls,records,quitDeadlines,control,adapter,setApps:v=>apps=v,setNow:v=>now=v,setInput:v=>input=v,setFrontmost:v=>frontmost=v});
}
(async()=>{
  await scenario({},({calls})=>assert.deepEqual(calls,['quit','launch','show']));
  await scenario({baseline:[app()]},({calls})=>assert.deepEqual(calls,[]));
  for(const snapshot of [{inputIdleMs:100},{frontmostPid:30}])await scenario({snapshot},({calls})=>assert.deepEqual(calls,[]));
  for(const overrides of [{launchedAt:1000},{launchedAt:101000},{argumentsKnown:false},{plainLaunch:false},{debugPort:'39222'},{debugPort:'9222'}])await scenario({fresh:[app('new',overrides)]},({calls})=>assert.deepEqual(calls,[]));
  await scenario({fresh:[app(),app('other',{pid:99})]},({calls})=>assert.deepEqual(calls,[]));
  await scenario({lastAttemptAt:99000},({calls})=>assert.deepEqual(calls,[]));
  await scenario({portInUse:true},({calls,records})=>{assert.deepEqual(calls,[]);assert.ok(records.includes('port-in-use'));});
  await scenario({fresh:[app('new',{finishedLaunching:false})]},async({calls,control,setApps})=>{
    assert.deepEqual(calls,[]);assert.equal(control.pendingLaunch,true);
    setApps([app()]);await control.tick();assert.deepEqual(calls,['quit','launch','show']);
  });
  // Replay a window ready at 7948 ms but first sampled as ready at 8096 ms, and a slower cold start.
  for(const ageAtReadySample of [8096,13000]) {
    const starting=app('slow',{finishedLaunching:false});
    await scenario({fresh:[starting],snapshot:{inputIdleMs:ageAtReadySample+169}},async({control,calls,quitDeadlines,setApps,setNow})=>{
      setNow(starting.launchedAt+ageAtReadySample-200);
      await control.tick();
      assert.equal(control.pendingLaunch,true);
      setNow(starting.launchedAt+ageAtReadySample);
      setApps([{...starting,finishedLaunching:true}]);
      await control.tick();
      assert.deepEqual(calls,['quit','launch','show'],`ordinary cold start at ${ageAtReadySample} ms`);
      assert.ok(quitDeadlines[0]>starting.launchedAt+ageAtReadySample && quitDeadlines[0]<=starting.launchDeadline);
      await control.tick();
      assert.equal(quitDeadlines.length,1);
    });
  }
  // Input idle time belongs to the native sample, even if its reply spends time in transit.
  const delayedSample={inputIdleMs:1000};
  const delayedApp=app('delayed',{finishedLaunching:false});
  await scenario({fresh:[delayedApp],snapshot:delayedSample},async({control,calls,setApps,setNow})=>{
    delayedSample.sampledAt=delayedApp.launchedAt+13000;
    delayedSample.inputIdleMs=13020;
    setNow(delayedSample.sampledAt+100);
    setApps([{...delayedApp,finishedLaunching:true}]);await control.tick();
    assert.deepEqual(calls,['quit','launch','show']);
  });
  const slow=app('slow',{finishedLaunching:false});
  const untouched={inputIdleMs:60000};
  await scenario({fresh:[slow],snapshot:untouched},async({control,calls,setNow,setInput,setApps})=>{
    setNow(slow.launchedAt+9000);setInput('2');untouched.inputIdleMs=0;
    await control.tick();
    assert.equal(control.pendingLaunch,false);
    setNow(slow.launchedAt+13000);untouched.inputIdleMs=4000;setApps([{...slow,finishedLaunching:true}]);
    await control.tick();
    assert.deepEqual(calls,[],'input during cold start cancels this instance');
  });
  await scenario({fresh:[slow],snapshot:{inputIdleMs:60000}},async({control,calls,setNow,setApps})=>{
    setNow(slow.launchDeadline+1);setApps([{...slow,finishedLaunching:true}]);
    await control.tick();await control.tick();
    assert.equal(control.pendingLaunch,false);
    assert.deepEqual(calls,[],'a late window cannot revive a timed-out launch');
  });
  await scenario({foreground:30,snapshot:{inputIdleMs:60000}},async({control,calls,setNow,setFrontmost})=>{
    setNow(101800);await control.tick();
    setNow(102100);setFrontmost(20);await control.tick();await control.tick();
    assert.deepEqual(calls,[],'polling a visible background window must not extend its foreground grace');
  });
  await scenario({fresh:[app('preexisting',{launchedAt:97500})]},({calls})=>assert.deepEqual(calls,[],'process predating the initial scan'));
  // Workspace may announce launch before focus is assigned. Give it time to finish, then stop observing.
  await scenario({foreground:30},async({calls,control,setFrontmost})=>{
    assert.equal(control.pendingLaunch,true);assert.deepEqual(calls,[]);
    setFrontmost(20);await control.tick();assert.deepEqual(calls,['quit','launch','show']);
  });
  const background={frontmostPid:30};
  await scenario({snapshot:background},async({calls,control,setNow})=>{
    setNow(110000);await control.tick();assert.equal(control.pendingLaunch,false);
    background.frontmostPid=20;await control.tick();assert.deepEqual(calls,[]);
  });
  await scenario({failReceipt:true},({calls,records})=>{assert.deepEqual(calls,[]);assert.ok(records.includes('error'));});
  await scenario({quit:false},async({calls,control})=>{await control.tick();assert.deepEqual(calls,['quit']);});
  await scenario({exit:false},({calls,records})=>{assert.deepEqual(calls,['quit']);assert.ok(records.includes('quit-timeout'));});
  await scenario({onSleep:({setInput})=>setInput('2')},({calls})=>assert.deepEqual(calls,['quit']));
  await scenario({onSleep:({setApps})=>setApps([app('manual-reopen')])},({calls})=>assert.deepEqual(calls,['quit']));
  await scenario({onSleep:({stop})=>stop()},({calls})=>assert.deepEqual(calls,['quit']));
  await scenario({launch:false},({calls})=>assert.deepEqual(calls,['quit','launch']));
  await scenario({},async({calls,control,setApps,setNow})=>{
    await control.tick();setApps([app('stripped-args')]);await control.tick();
    setNow(500000);await control.tick(); // do not restart an ignored instance after cooldown
    assert.deepEqual(calls,['quit','launch','show']);
  });
  // Switch to a browser during the launch callback: never activate Codex afterwards.
  let input='1', calls=[], now=98000, apps=[];
  const adapter={snapshot:async()=>({apps,sampledAt:now,frontmostPid:apps.length?20:30,inputStamp:input,inputIdleMs:10000}),portInUse:async()=>false,record:async()=>{},quit:async()=>{calls.push('quit');apps=[];return{accepted:true};},launch:async()=>{calls.push('launch');input='2';return{launched:true,key:'newer',pid:21};},show:async(a,stamp)=>{if(stamp===input)calls.push('show');return{shown:false};}};
  const control=new StartupController(adapter,{now:()=>now,sleep:async ms=>{now+=ms;}});
  await control.tick();now=100000;apps=[app()];await control.tick();assert.deepEqual(calls,['quit','launch']);
  console.log('PASS Windows startup: 8096 ms and 13 s cold starts, bounded foreground grace, input cancellation, existing instances, cooldown and single graceful relaunch');
})().catch(error=>{console.error(error);process.exitCode=1;});
