'use strict';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const FOREGROUND_GRACE_MS = 2000;
class StartupController {
  constructor(adapter, {now=Date.now, sleep=delay, lastAttemptAt=0, cooldownMs=120000}={}) {
    Object.assign(this,{adapter,now,sleep,lastAttemptAt,cooldownMs});
    this.watchingSince=null; this.pendingCandidate=null; this.seen=new Set(); this.busy=false; this.stopped=false;
  }
  stop() { this.stopped=true; }
  get pendingLaunch() { return this.pendingCandidate!==null; }

  async selectLaunch(snapshot) {
    const {apps,sampledAt,inputStamp,inputIdleMs,frontmostPid}=snapshot;
    if(this.watchingSince===null) {
      for(const app of apps)this.seen.add(app.key);
      this.watchingSince=sampledAt;
      await this.adapter.record('watching',{existingApps:apps.length});
      return null;
    }

    const app=apps.length===1 ? apps[0] : null;
    if(this.pendingCandidate && this.pendingCandidate.key!==app?.key) {
      this.seen.add(this.pendingCandidate.key);
      this.pendingCandidate=null;
    }
    if(this.seen.size>256)this.seen=new Set(apps.map(item=>item.key).filter(key=>this.seen.has(key)));
    if(!app) {
      for(const item of apps)this.seen.add(item.key);
      return null;
    }
    if(this.seen.has(app.key))return null;
    if(app.launchedAt<this.watchingSince || !app.argumentsKnown || !app.plainLaunch || app.debugPort!==null) {
      this.seen.add(app.key);
      this.pendingCandidate=null;
      return null;
    }

    // The native snapshot supplies the process's absolute cold-start deadline.
    // After the first usable window, subsequent polls may only shorten the remaining time.
    const candidate=this.pendingCandidate ?? {key:app.key,inputStamp,deadline:app.launchDeadline};
    if(app.finishedLaunching) {
      candidate.deadline=Math.min(candidate.deadline,Math.floor(sampledAt)+FOREGROUND_GRACE_MS);
    }
    const now=this.now();
    const age=sampledAt-app.launchedAt;
    let reason;
    if(!Number.isFinite(age) || age<0 || !Number.isFinite(app.launchDeadline) || now>app.launchDeadline) reason='launch-age';
    else if(!inputStamp || inputStamp==='unknown') reason='input-unavailable';
    else if(inputStamp!==candidate.inputStamp || !(inputIdleMs>=age)) reason='user-input';
    else if(now>candidate.deadline) reason='foreground-timeout';

    if(!reason && (!app.finishedLaunching || frontmostPid!==app.pid)) {
      this.pendingCandidate=candidate;
      return null;
    }
    // A terminal decision consumes this PID + creation time, including a rejected launch.
    this.pendingCandidate=null;
    this.seen.add(app.key);
    if(reason) {
      await this.adapter.record('skipped-active-or-background',{
        reason,ageMs:Math.round(now-app.launchedAt),inputIdleMs,frontmostPid,processKey:app.key
      });
      return null;
    }
    return {app,deadline:candidate.deadline};
  }

  async tick() {
    if(this.busy||this.stopped)return;
    this.busy=true;
    try {
      const snapshot=await this.adapter.snapshot();
      const launch=await this.selectLaunch(snapshot);
      if(!launch)return;
      const {app,deadline:quitDeadline}=launch;
      if(this.lastAttemptAt && this.now()-this.lastAttemptAt<this.cooldownMs) {
        await this.adapter.record('skipped-cooldown'); return;
      }
      if(await this.adapter.portInUse()) { await this.adapter.record('port-in-use'); return; }
      if(this.stopped)return;
      // Durable receipt must succeed before any quit request. A failure/restart cannot cause a loop.
      this.lastAttemptAt=this.now();
      await this.adapter.record('attempt',{lastAttemptAt:this.lastAttemptAt,processKey:app.key});
      if(this.stopped)return;
      const quit=await this.adapter.quit(app,snapshot.inputStamp,quitDeadline);
      if(!quit.accepted) { await this.adapter.record('quit-refused',{
        reason:quit.reason||'unknown',errorCode:quit.errorCode??null,
        processCount:quit.processCount??null,rebootReason:quit.rebootReason??null
      }); return; }
      const deadline=this.now()+10000;
      let absent=null;
      while(!this.stopped&&this.now()<deadline) {
        await this.sleep(200);
        const current=await this.adapter.snapshot();
        if(current.apps.some(a=>a.key!==app.key)) {
          for(const a of current.apps)this.seen.add(a.key);
          await this.adapter.record('another-instance-started'); return;
        }
        if(current.apps.length===0) { absent=current; break; }
      }
      if(this.stopped)return;
      if(!absent) { await this.adapter.record('quit-timeout'); return; }
      // User input during shutdown means they may have canceled/changed their mind; do not reopen.
      if(absent.inputStamp!==snapshot.inputStamp) { await this.adapter.record('canceled-by-input'); return; }
      await this.sleep(250);
      const beforeLaunch=await this.adapter.snapshot();
      if(this.stopped||beforeLaunch.apps.length||beforeLaunch.inputStamp!==snapshot.inputStamp) {
        for(const a of beforeLaunch.apps)this.seen.add(a.key);
        await this.adapter.record('reopen-canceled'); return;
      }
      const opened=await this.adapter.launch(snapshot.inputStamp,beforeLaunch.frontmostPid);
      if(!opened.launched) { await this.adapter.record('launch-failed'); return; }
      if(opened.key)this.seen.add(opened.key);
      if(this.stopped)return;
      // Only complete the user's original foreground launch if they have not interacted elsewhere.
      const shown=await this.adapter.show(opened,snapshot.inputStamp,beforeLaunch.frontmostPid);
      await this.adapter.record('reopened',{shown:!!shown.shown,processKey:opened.key});
    } catch(error) {
      await this.adapter.record('error',{message:error.message}).catch(()=>{});
    } finally { this.busy=false; }
  }
}
module.exports={StartupController};
