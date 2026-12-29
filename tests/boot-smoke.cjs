// In-memory DOM and device stubs. No Electron window, network, user profile or desktop capture.
"use strict";

const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const root=__dirname,asar=path.resolve(root,"..");
const main=path.join(asar,'src/main/main.js'),req=createRequire(main);
const frame={},sender={mainFrame:frame,send(){}};
const mock={app:{getPath:()=>asar,commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,
 getLocale:()=>"ru",whenReady:()=>new Promise(()=>{}),on(){},getAppPath:()=>asar,getVersion:()=>"0.4.1"},
 ipcMain:{handle(){},on(){}},screen:{getAllDisplays:()=>[]}};
const fakeLog={info(){},error(){},warn(){},dir:()=>root,file:()=>main};
const api=new Function("require","__dirname","process",fs.readFileSync(main,"utf8")+
 '\nreturn {readSettings,registerIpc,setMain:w=>{mainWindow=w}};')
(name=>name==="electron"?mock:name==="./log"?fakeLog:req(name),path.dirname(main),Object.create(process,{on:{value(){}}}));
api.setMain({webContents:sender,isDestroyed:()=>false,isVisible:()=>false});
const handlers=new Map();mock.ipcMain.handle=(ch,fn)=>handlers.set(ch,fn);api.registerIpc();
const ipcRenderer={on(){},send(){},invoke:async(ch,p)=>{
 if(!handlers.has(ch))throw Error('missing IPC '+ch);
 if(ch==="settings:get")return {...api.readSettings(),mic:false,systemAudio:false,webcam:false,lang:"ru"};
 if(ch==="app:info")return {...await handlers.get(ch)({sender,senderFrame:frame},p),automation:true,isVisible:false};
 if(ch==="sources:list")return [{id:"screen:0:0",kind:"screen",displayId:"1",name:"Test screen"}];
 if(ch==="library:list")return [];
 if(ch==="disk:free")return {free:1234567890};
 if(ch==="update:state")return {info:null};
 return {ok:false};
}};
const load=f=>fs.readFileSync(path.join(asar,'src',f),'utf8');
const noop=()=>{};
global.window={addEventListener:noop,removeEventListener:noop,matchMedia:()=>({matches:false,addEventListener:noop}),devicePixelRatio:1};
new Function('require',load('main/preload.js'))(()=>({contextBridge:{exposeInMainWorld:(k,v)=>window[k]=v},ipcRenderer}));
const ids=new Map();
class Elm{
 constructor(id){Object.assign(this,{id,children:[],options:[],selectedOptions:[],value:"",textContent:"",hidden:false,dataset:{},style:{setProperty:noop,removeProperty:noop},classList:{add:noop,remove:noop,toggle:noop,contains:()=>false},attributes:[],handlers:{}})}
 addEventListener(k,cb){this.handlers[k]=cb}
 getAttribute(){return null}
 removeAttribute(){} setAttribute(){} removeEventListener(){} replaceChildren(...children){this.children=children;this.options=children}
 appendChild(e){this.children.push(e);this.options.push(e);return e}
 getBoundingClientRect(){return {width:800,height:600,left:0,top:0}}
 querySelectorAll(){return []}
 closest(){return this}
 append(...args){this.children.push(...args)}
 prepend(...args){this.children.unshift(...args)}
 querySelector(){return new Elm('child')}
}
const el=id=>ids.get(id)||null;
for (const m of load('renderer/index.html').matchAll(/\bid="([^"]+)"/g))ids.set(m[1],new Elm(m[1]));
global.document=Object.assign(new Elm('document'),{body:new Elm('body'),documentElement:new Elm('html'),getElementById:el,createElement:n=>new Elm(n),createElementNS:(ns,n)=>new Elm(n)});
window.document=document;
global.localStorage={getItem:()=>null,setItem:noop};global.location={search:"",href:'file:///index.html'};
global.requestAnimationFrame=()=>1;global.cancelAnimationFrame=noop;global.I18N=req('../i18n/i18n.js');
global.Option=Elm;global.Image=Elm;global.ResizeObserver=class{observe(){}};
Object.defineProperty(global,"navigator",{value:{userAgent:"Windows",mediaDevices:{enumerateDevices:async()=>[],addEventListener:noop}}});
global.sceneHtml=new Function(load("renderer/scenes.js").replace(/^export /gm,"")+"\nreturn sceneHtml;")();
const imports={};
const ui=load('renderer/app.js');
for(const [,names,f] of ui.matchAll(/^import \{([^}]+)\} from "([^"]+)";/gm)){
 const mod=load(path.join("renderer",f)).replace(/^import .*$/gm,"").replace(/^export /gm,"");
 Object.assign(imports,new Function(mod+"\nreturn {"+names+"};")());
}
const src=ui.replace(/^import .*$/gm,"").split("void boot().catch")[0];
const boot=new Function(...Object.keys(imports),src+'\nreturn boot;')(...Object.values(imports));
boot().then(async()=>{
 await new Promise(r=>setTimeout(r,200));
 const result=[el("brand-ver").textContent,el("sel-source").value,el("fast-save").checked,typeof el("btn-primary").handlers.click];
 console.log(result);require('node:assert/strict').deepEqual(result,["v0.4.1","screen:0:0",true,"function"]);process.exit(0);
}).catch(err=>{console.error(err);process.exit(1)});
