"use strict";
const {test,before,after}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),fsp=fs.promises,os=require("node:os"),path=require("node:path");
const {execFileSync}=require("node:child_process");
const {createRequire}=require("node:module");
const {once}=require("node:events");
const {Library,Sink,publish}=require("../src/main/storage");
const {selectSource,planVideo}=require("../src/main/media");
const {downloadAsset}=require("../src/main/updater");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"screen-revesane-check-"));
const out=path.join(root,"out");
fs.mkdirSync(out);
const log={info(){},warn(){},error(){}};
const appEvents={};
const app={getPath:()=>root,commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,
  getLocale:()=>"ru",whenReady:()=>new Promise(()=>{}),on:(name,cb)=>{appEvents[name]=cb},quit(){}};
const display={id:1,bounds:{width:2560,height:1440,x:0,y:0},scaleFactor:1};
const electron={app,Menu:{buildFromTemplate:tpl=>{for(const item of tpl){if(!item.label&&!item.type)throw Error("Invalid menu item: label or type is required");}return {items:tpl};}},
  desktopCapturer:{},session:{defaultSession:{}},screen:{getAllDisplays:()=>[display],getPrimaryDisplay:()=>display,getCursorScreenPoint:()=>({x:0,y:0})},
  ipcMain:{handle(){},on(){}},dialog:{showMessageBox:async()=>({response:1})},shell:{trashItem:async f=>fsp.rename(f,f+".trashed")}};
const file=path.resolve(__dirname,"../src/main/main.js");
const requireAt=createRequire(file);
const processMock=Object.create(process,{on:{value(){}}});
const api=new Function("require","__dirname","process",fs.readFileSync(file,"utf8")+
  '\nffmpegPath="ffmpeg";ffprobePath="ffprobe";return {displayChanged,makePreview,snapshotFromVideo,startCapture,receiveChunk,finishCapture,abortCapture,capture,writeSettings,readSettings,library,clearLibrary,mergeMedia,trimMedia,speedMedia,probeMedia,recoverPartFiles,exportHigh,saveScreenshot,listLibrary,registerIpc,installDisplayMediaHandler,trayMenu,getAppQuitting:()=>appQuitting,setAppQuitting:v=>{appQuitting=v},setMain:w=>{mainWindow=w},setProbe:p=>{ffprobePath=p}};')
  (name=>name==="electron"?electron:name==="./log"?log:requireAt(name),path.dirname(file),processMock);
function ff(...args){return execFileSync("ffmpeg",["-nostdin","-v","error",...args],{windowsHide:true,timeout:30000})}
const a=path.join(root,"a.mp4"),b=path.join(root,"b.mp4"),c=path.join(root,"c.webm");
let data;
before(async()=>{
 await api.writeSettings({outputDir:out,showPanel:false,hideSelf:false,fps:60,videoContainer:"mp4",videoEncoder:"x264",bitrateKbps:40000});
 ff("-f","lavfi","-i","testsrc2=s=320x180:r=30","-f","lavfi","-i","sine=frequency=500:sample_rate=48000","-t","2","-c:v","libx264","-profile:v","baseline","-c:a","aac",a);
 ff("-i",a,"-c:v","copy","-an",b);
 ff("-i",a,"-c:v","libvpx-vp9","-c:a","libopus",c);
 data=fs.readFileSync(a);
});
after(async()=>{
 if(api.capture.active)await api.abortCapture(api.capture.session.id);
 if(path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith("screen-revesane-check-"))
  await fsp.rm(root,{recursive:true,force:true,maxRetries:3});
});
const payload={target:{kind:"screen",sourceId:"screen:0:0",displayId:"1"},ext:".mp4",needPlaceholder:false};
async function begin(){
 const start=await api.startCapture(payload);
 assert.ok(start.ok,JSON.stringify(start));
 return start.sessionId;
}
async function done(sessionId,buf=data,extra={}){
 const r=await api.receiveChunk({sessionId,seq:0,buffer:buf});
 assert.ok(r.ok,JSON.stringify(r));
 return api.finishCapture({sessionId,recordedMs:2000,chunks:1,bytes:buf.length,...extra});
}
test("vanished source and changed display are never substituted",async()=>{
 const list=[{id:"screen:0:0",display_id:"1"},{id:"window:2:0"}];
 assert.equal(selectSource({kind:"window",sourceId:"window:old"},list),null);
 assert.equal(selectSource({...payload.target,displayId:"2"},list),null);
 assert.equal(selectSource(payload.target,list),list[0]);
 assert.equal((await api.startCapture({...payload,region:{displayId:1,displaySize:{width:1280,height:720}}})).ok,false);
});
test("parallel settings writes retain both changes",async()=>{
 await Promise.all([api.writeSettings({fps:60}),api.writeSettings({mic:true}),api.writeSettings({quality:"high"})]);
 const saved=JSON.parse(fs.readFileSync(path.join(root,"settings.json")));
 assert.equal(saved.mic,true);assert.equal(saved.fps,60);assert.equal(saved.quality,"high");
});
test("legacy files and replacements never go to bulk trash",async()=>{
 const write=(name,body)=>{const f=path.join(out,name);fs.writeFileSync(f,body);return f};
 const old=write("ScreenRevesane_old.mp4",data),part=write("old.part.mp4",data),music=write("music.wav","mine");
 const keep=write("changed.jpg","initial"),trash=write("registered.jpg","abc");
 for(const f of [keep,trash])await api.library.remember(f);
 fs.writeFileSync(keep,"updated file");
 const z=await api.clearLibrary();assert.equal(z.removed,1);
 assert.ok(fs.existsSync(trash+".trashed"));
 for(const f of [old,part,music,keep])assert.ok(fs.existsSync(f));
 assert.equal((await api.clearLibrary()).empty,true);
});
test("no-clobber publication",async()=>{
 const dest=path.join(root,"previous.mp4");fs.writeFileSync(dest,"keep");
 const f=await publish(a,dest);assert.notEqual(f,dest);assert.equal(fs.readFileSync(dest,"utf8"),"keep");
 assert.deepEqual(fs.readFileSync(f),data);
});
test("fast save is byte-identical, old packets and parallel starts are refused",async()=>{
 const id=await begin();
 assert.equal((await api.startCapture(payload)).ok,false);
 assert.equal((await api.clearLibrary()).ok,false);
 assert.equal((await api.receiveChunk({seq:0,sessionId:"unknown",buffer:data})).ok,false);
 const z=await done(id);assert.ok(z.ok,JSON.stringify(z));assert.equal(z.converted,false);
 assert.deepEqual(fs.readFileSync(z.path),data);assert.ok(await api.library.owned(z.path));
 assert.equal((await api.receiveChunk({seq:1,sessionId:id,buffer:data})).ok,false);
 assert.equal(api.capture.phase,"idle");
});
test("simultaneous stop requests share a single published file",async()=>{
 const id=await begin();await api.receiveChunk({sessionId:id,seq:0,buffer:data});
 const info={sessionId:id,chunks:1,bytes:data.length};
 const [x,y]=await Promise.all([api.finishCapture(info),api.finishCapture(info)]);
 assert.ok(x.ok);assert.equal(x.path,y.path);
});
test("invalid media and missing packets do not report success",async()=>{
 const z=await done(await begin(),Buffer.alloc(43,77));
 assert.ok(!z.ok && z.partial);assert.equal(fs.statSync(z.path).size,43);
 const m=await done(await begin(),data,{chunks:2});assert.ok(!m.ok && m.partial);
});
test("simulated ENOSPC keeps the partial source and reports an error",async()=>{
 const id=await begin();await api.receiveChunk({sessionId:id,seq:0,buffer:data});
 const sink=api.capture.sink;
 const closed=new Promise(res=>sink.stream.once("close",res));
 sink.stream.destroy(Object.assign(Error("test ENOSPC"),{code:"ENOSPC"}));await closed;
 const z=await api.finishCapture({sessionId:id,chunks:1,bytes:data.length});
 assert.equal(z.ok,false);assert.deepEqual(fs.readFileSync(z.path),data);assert.match(z.error,/ENOSPC/);
});
test("unknown .part files stay untouched, recovery is idempotent",async()=>{
 const f=path.join(out,"legacy.part.mp4"),dest=path.join(out,"legacy.mp4");
 fs.writeFileSync(f,data);fs.writeFileSync(dest,"mine");fs.utimesSync(f,new Date(100),new Date(100));
 const s=await api.library.begin(out,"ScreenRevesane_2026-12-28_11-12-16-020",".mp4",false);
 fs.writeFileSync(s.source,data);
 const first=await api.recoverPartFiles();assert.ok(first.fixed>=1);
 assert.equal((await api.recoverPartFiles()).fixed,0);
 assert.ok(fs.existsSync(s.source));assert.equal(fs.readFileSync(dest,"utf8"),"mine");assert.ok(fs.existsSync(f));
});
test("mixed audio concatenation keeps the correct audible half",async()=>{
 for(const pair of [[a,b],[b,a],[a,a],[b,b]]){
   const z=await api.mergeMedia({paths:pair});assert.ok(z.ok,JSON.stringify(z));
   const p=await api.probeMedia(z.path);assert.ok(Math.abs(p.duration-4)<0.12);assert.equal(p.hasAudio,pair.includes(a));
   if(p.hasAudio)for(const [i,f] of pair.entries()){
     const pcm=ff("-ss",String(.3+2*i),"-t","1","-i",z.path,"-map","0:a:0","-ac","1","-ar","8000","-f","s16le","-");
     let max=0;for(let j=0;j<pcm.length;j+=2)max=Math.max(max,Math.abs(pcm.readInt16LE(j)));
     assert.equal(max>200,f===a);
   }
 }
});
test("MP4 and WebM trim and all three speeds produce decodable media",async()=>{
 for(const f of [a,c]){
   for(const speed of [0,0.5,1.5,2]){
     const z=speed?await api.speedMedia({filePath:f,speed}):await api.trimMedia({filePath:f,startSec:.1,endSec:1.1,accurate:true});
     assert.ok(z.ok,JSON.stringify(z));
     const p=await api.probeMedia(z.path);assert.equal(p.codec,f===a?"h264":"vp9");assert.ok(p.hasAudio);
     assert.ok(Math.abs(p.duration-(speed?2/speed:1))<.16,String(p.duration));
     ff("-xerror","-i",z.path,"-f","null","-");
   }
 }
});
test("explicit H264 copy, independent AC3 conversion, separate High export",async()=>{
 await api.writeSettings({videoCodec:"h264",videoEncoder:"copy",audioCodec:"auto"});
 const q=await done(await begin());assert.equal(q.converted,false);
 await api.writeSettings({audioCodec:"ac3"});
 const z=await done(await begin());assert.ok(z.converted,JSON.stringify(z));
 const p=await api.probeMedia(z.path);assert.equal(p.audioCodec,"ac3");assert.equal(p.profile,"Constrained Baseline");
 const e=await api.exportHigh({filePath:q.path});assert.ok(e.ok,JSON.stringify(e));
 assert.equal((await api.probeMedia(e.path)).profile,"High");assert.deepEqual(fs.readFileSync(q.path),data);
 await api.writeSettings({videoCodec:"auto",videoEncoder:"x264",audioCodec:"auto"});
});
test("missing ffprobe keeps original and identifies it as unverified",async()=>{
 api.setProbe(null);
 try{const r=await done(await begin());assert.ok(r.ok&&r.note);assert.deepEqual(fs.readFileSync(r.path),data);}
 finally{api.setProbe("ffprobe")}
});
test("missing digest refuses download before network access",async()=>{
 const z=await downloadAsset({asset:{url:"https://github.com/Revesane/screen-revesane/releases/download/v/test.exe"},fetch:()=>{throw Error("unexpected network")}});
 assert.equal(z.ok,false);
});

const recorderCode=fs.readFileSync(path.join(__dirname,"../src/recorder/recorder.js"),"utf8").replace(/^export /gm,"");
function recorderClass(devices={}){
 class Media {static isTypeSupported(){return true}}
 class Context {createMediaStreamDestination(){return {stream:{}}} async close(){}}
 return new Function("navigator","I18N","MediaRecorder","AudioContext",recorderCode+"\nreturn Recorder;")
  ({userAgent:"Windows",mediaDevices:devices},{t:s=>s},Media,Context);
}
test("late final packet and delayed disk acknowledgements are included after stop",async()=>{
 const id=await begin(), Recorder=recorderClass();
 const rec=new Recorder({onChunk:async(buffer,seq)=>{
   await new Promise(resolve=>setTimeout(resolve,120));
   return api.receiveChunk({sessionId:id,seq,buffer});
 }});
 const fake=rec._recorder=new EventTarget();
 fake.state="recording";
 const emit=buf=>fake.dispatchEvent(Object.assign(new Event("dataavailable"),{data:new Blob([buf])}));
 fake.stop=()=>{fake.state="inactive";setTimeout(()=>{emit(data.subarray(2100));fake.dispatchEvent(new Event("stop"))},95)};
 rec._wirePackets(fake);emit(data.subarray(0,2100));
 const stop=await rec.stop();assert.equal(stop.bytes,data.length);assert.equal(stop.chunks,2);
 const result=await api.finishCapture({sessionId:id,...stop,recordedMs:2000});
 assert.ok(result.ok,JSON.stringify(result));assert.deepEqual(fs.readFileSync(result.path),data);
});
test("unavailable only microphone prevents audio capture",async()=>{
 const Recorder=recorderClass({getUserMedia:async()=>{throw Error("no mic")}});
 const rec=new Recorder();
 try{await assert.rejects(rec.startAudio({mic:true,systemAudio:false}),/микрофон/)}
 finally{await rec.cancel()}
});
test("track loss warns once and ends audio-only when the last input is lost",()=>{
 const errors=[],warnings=[],Recorder=recorderClass();
 const rec=new Recorder({onError:e=>errors.push(e),onWarning:w=>warnings.push(w)});
 const track=()=>Object.assign(new EventTarget(),{readyState:"live"});
 const mic=track(),system=track();
 rec._micStream={getAudioTracks:()=>[mic]};rec._meters={mic:{},system:{}};
 rec.active=true;rec._recorder={};
 rec._watchAudio([system],true);
 mic.readyState="ended";mic.dispatchEvent(new Event("ended"));
 assert.equal(warnings.length,1);assert.equal(errors.length,0);
 system.readyState="ended";system.dispatchEvent(new Event("ended"));
 assert.equal(errors.length,1);assert.throws(()=>rec._watchAudio([system],true),/звука/);
});
test("cancelled prewarm closes a late stream and rejects changed display and loopback",async()=>{
 let resolve,stopped=0;
 const Recorder=recorderClass({getDisplayMedia:()=>new Promise(r=>{resolve=r})});
 const rec=new Recorder();
 const stream={getTracks:()=>[{stop:()=>stopped++}],getVideoTracks:()=>[{readyState:"live"}]};
 const pending=rec.prewarm({target:payload.target});
 rec.dropPrewarm();resolve(stream);
 assert.equal((await pending).ok,false);assert.equal(stopped,1);
 for(const diff of [{displayId:2},{systemAudio:true}]){
   rec._warm={...payload.target,stream,audio:false,at:Date.now()};
   assert.equal(rec._takeWarm({...payload.target,...diff}),null);
 }
 assert.equal(stopped,3);
});
test("monitor identity survives list refresh and region follows the picked display",()=>{
 const ui=fs.readFileSync(path.join(__dirname,"../src/renderer/app.js"),"utf8");
 const state={mode:"screen",selected:{},sources:[{kind:"screen",id:"screen:0:0",displayId:0}]};
 const controls=new Function("state",ui.slice(ui.indexOf("function selectScreen("),ui.indexOf("async function refreshSources("))+"\nreturn {selectScreen,currentTarget}")(state);
 controls.selectScreen(state.sources[0]);
 assert.equal(controls.currentTarget().displayId,0);
 state.sources[0].displayId=5;assert.equal(controls.currentTarget(),null);
 state.mode="region";state.region={displayId:5};assert.equal(controls.currentTarget().displayId,5);
 state.sources=[];assert.equal(controls.currentTarget(),null);
});
test("main IPC rejects mismatched senders, stale sessions, replaced monitors and unauthorized paths",async()=>{
 const handlers=new Map();let handler;
 electron.ipcMain.handle=(channel,fn)=>handlers.set(channel,fn);
 electron.session.defaultSession.setDisplayMediaRequestHandler=fn=>handler=fn;
 const frame={},sender={mainFrame:frame,send(){}},window={webContents:sender,isDestroyed:()=>false,setContentProtection(){}};
 const call=(ch,p,other=frame)=>handlers.get(ch)({sender,senderFrame:other},p);
 const request=(f=frame,audioRequested=false)=>new Promise(resolve=>handler({frame:f,audioRequested},resolve));
 const screen={id:"screen:0:0",display_id:"1"};
 electron.desktopCapturer.getSources=async()=>[screen,{id:"window:17:0"}];
 api.registerIpc();api.installDisplayMediaHandler();api.setMain(window);
 try{
   assert.equal((await call("capture:arm",payload.target,{})).ok,false);
   assert.equal((await call("library:delete",{filePath:a})).ok,false);
   assert.equal((await call("settings:set",{outputDir:root})).ok,false);
   assert.equal((await call("capture:loopbackArm",{sessionId:"stale"})).ok,false);
   assert.equal((await call("capture:arm",{kind:"window",sourceId:"window:1:0"})).ok,true);
   assert.deepEqual(await request(),{});
   await call("capture:arm",payload.target);
   assert.deepEqual(await request({}),{});
   assert.equal((await request()).video,screen);
   screen.display_id="2";assert.deepEqual(await request(),{});
   assert.equal((await api.startCapture({...payload,target:{...payload.target,displayId:2}})).ok,false);
   screen.display_id="1";
   let finishLookup;electron.desktopCapturer.getSources=()=>new Promise(resolve=>{finishLookup=resolve});
   const result=request();await call("capture:arm",null);finishLookup([screen]);assert.deepEqual(await result,{});
   assert.ok(fs.existsSync(a));
 } finally{api.setMain(null)}
});
test("failed publication after FFmpeg retains input bytes and never reports success",async()=>{
 const original=fsp.link;
 const id=await begin();let attempted=false;
 try {
   fsp.link=async(source,dest)=>{attempted=true;throw Object.assign(Error("locked output"),{code:"EACCES"})};
   const bytes=fs.readFileSync(c);
   const result=await done(id,bytes);
   assert.ok(attempted);assert.ok(!result.ok && result.partial);
   assert.deepEqual(fs.readFileSync(result.path),bytes);
 }finally{fsp.link=original}
});
test("snapshot requires a real decodable frame, not just FFmpeg success",async()=>{
 const good=await api.snapshotFromVideo({filePath:a,atSec:0.5});
 assert.ok(good.ok,JSON.stringify(good));assert.equal((await api.probeMedia(good.path)).codec,"png");
 const bad=await api.snapshotFromVideo({filePath:a,atSec:300});
 assert.equal(bad.ok,false);
});
test("actual mime fallback wins without ffprobe",async()=>{
 api.setProbe(null);
 try{
  const bytes=fs.readFileSync(c),z=await done(await begin(),bytes,{mimeType:"video/webm;codecs=vp9,opus"});
  assert.ok(z.ok);assert.equal(path.extname(z.path),".webm");assert.deepEqual(fs.readFileSync(z.path),bytes);
 }finally{api.setProbe("ffprobe")}
});
test("audio-only Opus input exported to PCM WAV",async()=>{
 const file=path.join(root,"tone.webm");
 ff("-i",c,"-vn","-c:a","copy",file);
 await api.writeSettings({audioFormat:"wav"});
 const id=await api.startCapture({...payload,ext:".webm",audio:true});
 assert.ok(id.ok,JSON.stringify(id));
 const result=await done(id.sessionId,fs.readFileSync(file),{expectAudio:true});
 assert.ok(result.ok,JSON.stringify(result));
 assert.equal((await api.probeMedia(result.path)).audioCodec,"pcm_s16le");
 ff("-xerror","-i",result.path,"-f","null","-");
});
test("30 fast finalizations of a synthetic 60 s 60 fps MP4 retain identical bytes",async()=>{
 const clip=path.join(root,"minute.mp4");
 ff("-f","lavfi","-i","testsrc2=s=640x360:r=60","-f","lavfi","-i","sine=frequency=500:sample_rate=48000","-t","60","-c:v","libx264","-preset","veryfast","-profile:v","baseline","-c:a","aac",clip);
 const buf=fs.readFileSync(clip),times=[];
 const digest=b=>require("node:crypto").createHash("sha256").update(b).digest("hex");
 const expected=digest(buf);
 assert.ok(Math.abs((await api.probeMedia(clip)).duration-60)<0.1);
 for(let i=0;i<30;i++){
   const id=await begin();
   assert.ok((await api.receiveChunk({sessionId:id,seq:0,buffer:buf})).ok);
   const start=performance.now();
   const z=await api.finishCapture({sessionId:id,chunks:1,bytes:buf.length,recordedMs:60000,expectAudio:true});
   times.push(Math.round(performance.now()-start));
   assert.ok(z.ok && !z.converted && !z.note,JSON.stringify(z));
   assert.equal(digest(fs.readFileSync(z.path)),expected);
 }
 times.sort((a,b)=>a-b);
 console.log("SAVE_BENCH",JSON.stringify({bytes:buf.length,sha256:expected,median:times[14],p95:times[28],max:times[29],times}));
});

test("reconfigured monitor requests stop only for the selected screen",async()=>{
 const sent=[];
 const id=await begin();
 api.setMain({webContents:{send:(...msg)=>sent.push(msg)},isDestroyed:()=>false,setContentProtection(){}});
 try {
  api.displayChanged({id:5});assert.equal(sent.some(x=>x[1]==="stop"),false);
  api.displayChanged(display);assert.equal(sent.filter(x=>x[1]==="stop").length,1);
  const result=await done(id);assert.ok(result.ok && result.note);assert.deepEqual(fs.readFileSync(result.path),data);
 } finally {api.setMain(null)}
});
test("an oversized frame cannot be drawn using a stale region",async()=>{
 let drawn=0,errors=0;
 const Recorder=recorderClass(),rec=new Recorder({onError:()=>errors++});
 Object.assign(rec,{active:true,_video:{readyState:3,videoWidth:2000,videoHeight:1000},
   _ctx:{drawImage:()=>drawn++},_regionSize:{vw:1280,vh:720},_geom:{cx:0,cy:0,cw:200,ch:150}});
 rec._draw();rec._draw();await Promise.resolve();assert.equal(drawn,0);assert.equal(errors,1);
});
test("editor cache supports parallel previews without temp collisions",async()=>{
 const movie=path.join(root,"mirror.mkv");
 ff("-i",a,"-c","copy",movie);
 const results=await Promise.all([api.makePreview(movie),api.makePreview(movie)]);
 for(const z of results)assert.ok(z.ok,JSON.stringify(z));
 const next=await api.makePreview(movie);assert.ok(next.cached);
 const p=await api.probeMedia(require("node:url").fileURLToPath(next.url));
 assert.equal(p.codec,"h264");assert.equal(p.hasAudio,true);
});
test("quit waits for the shared finalization promise",async()=>{
 const id=await begin();
 await api.receiveChunk({sessionId:id,seq:0,buffer:data});
 const finish=api.finishCapture({sessionId:id,chunks:1,bytes:data.length});
 let prevented=false,quit=0;
 app.quit=()=>quit++;
 appEvents["before-quit"]({preventDefault(){prevented=true}});
 assert.ok(prevented);assert.equal(quit,0);
 assert.ok((await finish).ok);
 await new Promise(resolve=>setTimeout(resolve,350));assert.equal(quit,1);
});
test("tray menu builds and its quit item marks the app as quitting",()=>{
 const menu=api.trayMenu();
 const quit=menu.items.at(-1);
 assert.equal(quit.label,"Выйти из программы");
 api.setAppQuitting(false);
 quit.click();
 assert.equal(api.getAppQuitting(),true);
});
