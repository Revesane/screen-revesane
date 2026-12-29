"use strict";
const path = require("node:path");
const fsp = require("node:fs/promises");
const {publish,tempName} = require("./storage");

// Decide separately for the two tracks. A codec choice is not a request to re-encode.
function planVideo({container,ext,settings:s,probe:p,watermark:wm,videoKey,audioKey}) {
  const fast = s.fastSave !== false || s.videoEncoder === "copy";
  const native = "." + container === ext;
  const videoMatch = p?.codec === videoKey || (videoKey === "h264" && p?.codec === "avc1");
  const audioMatch = !p?.hasAudio || p.audioCodec === audioKey ||
    (audioKey === "pcm" && p.audioCodec?.startsWith("pcm_"));
  const copyVideo = videoMatch && !wm && (videoKey !== "h264" || fast || /high/i.test(p.profile));
  const copyAudio = audioMatch && !(p?.hasAudio && (Number(s.channels) || Number(s.sampleRate)));
  const direct = native && copyVideo && copyAudio;
  return {direct,copyVideo,copyAudio};
}
function valid(p,audioOnly,expectAudio=false) {
  return !!p && (audioOnly ? p.hasAudio : p.width>0 && p.height>0 && !!p.codec) &&
    (!expectAudio || p.hasAudio);
}
function shortBy(p,ms) {
  if (!(ms>3000) || !p?.duration) return false;
  return ms-p.duration*1000>Math.max(1500,ms*0.04);
}
function editorArgs(outPath,s) {
  if (/\.webm$/i.test(outPath)) return ["-c:v","libvpx-vp9","-crf","24","-b:v","0","-row-mt","1","-cpu-used","4","-c:a","libopus","-b:a","160k"];
  return ["-c:v","libx264","-profile:v","high","-preset","veryfast","-crf","20","-pix_fmt","yuv420p","-c:a","aac","-b:a",String(Number(s.audioQuality)||192)+"k","-movflags","+faststart"];
}
function editorExt(file) {
  const ext=path.extname(file).toLowerCase();
  return [".mp4",".webm",".mkv",".mov"].includes(ext) ? ext : ".mp4";
}
// Editor output is never advertised until FFmpeg and the stream check both succeed.
async function editFile({dest,args,run,probe,expectAudio=false,verify=true,remember}) {
  const tmp=tempName(dest);
  try {
    const res=await run([...args,tmp]);
    if(!res.ok) throw Error(res.error || "FFmpeg");
    const size=(await fsp.stat(tmp)).size;
    if (!size || (verify && !valid(await probe(tmp),false,expectAudio))) throw Error("Проверка результата не пройдена");
    const file=await publish(tmp,dest);
    await remember(file);
    return {ok:true,path:file,size};
  } catch(err) {return {ok:false,reason:"ffmpeg",error:err.message};}
  finally {await fsp.unlink(tmp).catch(()=>{});}
}
function joinArgs(paths,probes,s) {
  if(!probes.every(p=>valid(p,false) && p.duration>0)) throw Error("Не удалось проверить все клипы");
  const width=Math.ceil(probes[0].width/2)*2, height=Math.ceil(probes[0].height/2)*2;
  const audio=probes.some(p=>p.hasAudio);
  const filters=[];
  paths.forEach((_,i)=>{
    const duration=probes[i].videoDuration || probes[i].duration;
    filters.push("["+i+":v:0]setpts=PTS-STARTPTS,scale="+width+":"+height+":force_original_aspect_ratio=decrease:force_divisible_by=2,pad="+width+":"+height+":(ow-iw)/2:(oh-ih)/2,setsar=1[v"+i+"]");
    if(audio) {
      const track=probes[i].hasAudio
        ? "["+i+":a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,apad"
        : "anullsrc=r=48000:cl=stereo";
      filters.push(track+",atrim=duration="+duration+",asetpts=PTS-STARTPTS[a"+i+"]");
    }
  });
  filters.push(paths.map((_,i)=>"[v"+i+"]"+(audio?"[a"+i+"]":"")).join("")+
    "concat=n="+paths.length+":v=1:a="+Number(audio)+"[outv]"+(audio?"[outa]":""));
  const args=[...paths.flatMap(p=>["-i",p]),"-filter_complex",filters.join(";"),"-map","[outv]",
    ...(audio?["-map","[outa]"]:["-an"]),...editorArgs(".mp4",s),"-g",String(Math.max(1,Math.round((s.fps||30)*(s.keyframeSec||1))))];
  return {args,audio};
}
function selectSource(target,sources) {
  const found=sources.find(s=>s.id===target?.sourceId);
  if(!found || !found.id.startsWith(target.kind+":")) return null;
  if(target.kind==="screen" && target.displayId!=null && String(found.display_id)!==String(target.displayId)) return null;
  return found;
}
module.exports={planVideo,valid,shortBy,editorArgs,editorExt,editFile,joinArgs,selectSource};
