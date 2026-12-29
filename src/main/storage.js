"use strict";
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { finished } = require("node:stream/promises");

const MEDIA = /\.(mp4|webm|png|jpe?g|mkv|mov|gif|wmv|f4v|ts|bmp|tiff?|mp3|m4a|wma|aac|opus|flac|wav)$/i;
const key = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
const isMedia = (file) => typeof file === "string" && MEDIA.test(file) && !/\.part[._]/i.test(path.basename(file));
const stage = (dir, id) => path.join(dir, ".sr-pending", id);
const tempName = (file) => path.join(path.dirname(file), ".sr-" + randomUUID() + ".part" + path.extname(file));
async function atomicJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), {encoding:"utf8",flag:"wx",flush:true});
    await fsp.rename(tmp, file);
  } finally {
    await fsp.unlink(tmp).catch(() => {});
  }
}
async function identity(file) {
  const s = await fsp.lstat(file, {bigint:true});
  if (!s.isFile() || s.isSymbolicLink()) throw Error("Not a regular file");
  return [s.dev,s.ino,s.birthtimeNs,s.mtimeNs,s.size].join("-");
}
async function inLibrary(file, roots) {
  if (!isMedia(file) || (process.platform==="win32" && path.basename(file).includes(":")) || !path.isAbsolute(file) || !roots.some(dir => key(dir) === key(path.dirname(file)))) return false;
  const s = await fsp.lstat(file).catch(() => null);
  return Boolean(s?.isFile() && !s.isSymbolicLink());
}
// The input remains intact until the new name has been checked. No replace-on-rename.
async function publish(file, dest) {
  const ext = path.extname(dest);
  for (let i=0; i<1000; i++) {
    const name = i ? dest.slice(0,-ext.length) + "_" + (i+1) + ext : dest;
    try {
      try { await fsp.link(file, name); }
      catch (err) {
        if (!["EPERM","EXDEV","ENOTSUP","ENOSYS","EINVAL","EOPNOTSUPP"].includes(err.code)) throw err;
        await fsp.copyFile(file, name, fs.constants.COPYFILE_EXCL);
      }
      if ((await fsp.stat(name)).size !== (await fsp.stat(file)).size) throw Error("Publication incomplete");
      return name;
    } catch (err) { if (err.code !== "EEXIST") throw err; }
  }
  throw Error("No unused filename available");
}
class Library {
  constructor(root, log) {
    this.root = root;
    this.log = log;
    this.file = path.join(root,"recordings-v1.json");
    this.sessions = path.join(root,"pending-v1");
    this.tasks = Promise.resolve();
    this.entries = new Map();
    try {
      for (const entry of JSON.parse(fs.readFileSync(this.file,"utf8"))) {
        if (typeof entry?.path === "string" && entry.identity) this.entries.set(key(entry.path),entry);
      }
    } catch (err) { if(err.code !== "ENOENT") log.warn("library",err.message); }
  }
  update(fn) {
    const p = this.tasks.then(async()=>{
      const next = new Map(this.entries);
      fn(next);
      await atomicJson(this.file,[...next.values()]);
      this.entries = next;
    });
    this.tasks = p.catch(err=>this.log.error("library",err.message));
    return p;
  }
  async remember(file) {
    if (!isMedia(file)) return;
    try {
      const entry = {path:file,identity:await identity(file)};
      await this.update(m=>m.set(key(file),entry));
    } catch(err) { this.log.warn("library","Файл сохранён без индексации: " + err.message); }
  }
  async owned(file) {
    const entry = this.entries.get(key(file));
    return !!entry && entry.identity === await identity(file).catch(()=>null);
  }
  async trash(files, roots, trashItem) {
    let removed=0,freed=0;
    const done=[];
    for (const file of new Set(files)) {
      try {
        if (!await inLibrary(file,roots) || !await this.owned(file)) continue;
        const size=(await fsp.stat(file)).size;
        await trashItem(file);
        removed++;freed+=size;
        done.push(key(file));
      } catch(err) { this.log.warn("library",err.message); }
    }
    if (done.length) await this.update(map=>done.forEach(k=>map.delete(k))).catch(()=>{});
    return {ok:true,removed,freed,skipped:files.length-removed};
  }
  async begin(dir, base, ext, audio) {
    const id=randomUUID();
    const folder=stage(dir,id);
    await fsp.mkdir(path.dirname(folder),{recursive:true});
    if ((await fsp.lstat(path.dirname(folder))).isSymbolicLink()) throw Error("Unsafe recording directory");
    await fsp.mkdir(folder);
    const manifest=path.join(this.sessions,id+".json");
    const record={id,dir,base,ext,audio};
    await atomicJson(manifest,record);
    return {...record,folder,manifest,source:path.join(folder,"source"+ext)};
  }
  async complete(session, published) {
    await this.remember(published);
    // A tombstone prevents recovery after interruption during cleanup.
    await atomicJson(session.manifest,{id:session.id,complete:true});
    await fsp.unlink(session.source).catch(()=>{});
    await fsp.rmdir(session.folder).catch(()=>{});
    await fsp.unlink(session.manifest).catch(()=>{});
  }
  async pending() {
    const files=await fsp.readdir(this.sessions).catch(()=>[]);
    const out=[];
    for(const f of files){
      try {
        if (!/^[a-f0-9-]{36}\.json$/.test(f)) continue;
        const manifest=path.join(this.sessions,f);
        const data=JSON.parse(await fsp.readFile(manifest,"utf8"));
        if (data.complete || typeof data.id!=="string" || data.id!==f.slice(0,-5) || !path.isAbsolute(data.dir) ||
          !/^ScreenRevesane_[\d_-]+$/.test(data.base) || ![".mp4",".webm"].includes(data.ext)) continue;
        const folder=stage(data.dir,data.id);
        const source=path.join(folder,"source"+data.ext);
        if ((await fsp.lstat(folder)).isSymbolicLink() || (await fsp.lstat(path.dirname(folder))).isSymbolicLink()) continue;
        const stat=await fsp.lstat(source);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size) out.push({...data,source,folder,manifest});
      } catch(err){ if (err.code!=="ENOENT") this.log.warn("capture",err.message); }
    }
    return out;
  }
}
// One writer per recording. Only one packet is in flight from the renderer.
class Sink {
  constructor(stream,onFault) {
    this.stream=stream; this.seq=0; this.bytes=0; this.queued=0; this.closed=false; this.error=null;
    this.onFault=onFault;
    this.pending=Promise.resolve();
    stream.on("error",e=>this.fail(e));
  }
  static async open(file,onFault) {
    const stream=fs.createWriteStream(file,{flags:"wx",flush:true});
    const sink=new Sink(stream,onFault);
    await once(stream,"open");
    return sink;
  }
  fail(e) {
    if (this.error) return;
    this.error=e;
    this.onFault?.(e);
  }
  async push(seq,buf) {
    if(this.closed||this.error) throw this.error || Error("Stream closed");
    if(seq!==this.seq || !buf?.length || this.queued+buf.length>64*1024*1024){
      this.fail(Error("Invalid recording packet"));throw this.error;
    }
    this.seq++; this.queued+=buf.length;
    this.pending=this.pending.then(async()=>{
      if(this.error) throw this.error;
      let ready;
      const callback=new Promise((resolve,reject)=>{
        ready=this.stream.write(buf,err=>err?reject(err):resolve());
      });
      await Promise.all([callback,ready?null:once(this.stream,"drain")]);
      this.bytes+=buf.length;
    }).catch(err=>{this.fail(err)}).finally(()=>{this.queued-=buf.length});
    await this.pending;
    if(this.error) throw this.error;
  }
  async close() {
    if(this.done) return this.done;
    this.closed=true;
    this.done=(async()=>{
      await this.pending;
      const end=finished(this.stream,{cleanup:true});
      this.stream.end();
      await end.catch(err=>this.fail(err));
      if(this.error) throw this.error;
    })();
    return this.done;
  }
}
module.exports={Library,Sink,atomicJson,publish,tempName,inLibrary,isMedia,key,identity};
