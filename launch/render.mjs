import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {writeFileSync} from 'node:fs'
import {frame} from './film.mjs'
const ff=process.env.FFMPEG||'ffmpeg'
const mode=process.argv[2], values=process.argv.slice(3).map(Number)
const name=i=>String(i).padStart(2,'0')
if(mode==='still'){
 for(const v of values){const start=Date.now();const pic=frame(Math.round(v*30));writeFileSync('build/still'+v+'.jpg',pic.toBuffer('image/jpeg',95));console.log(v,Date.now()-start)}
}else if(mode==='render'){
 const indexes=values.length?values:Array.from({length:14},(_,i)=>i)
 async function part(idx){
 const target='build/part'+name(idx)+'.mp4',start=Date.now()
 const enc=spawn(ff,['-hide_banner','-nostdin','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgba','-s','1920x1080','-r','30','-i','pipe:0','-an','-vcodec','libx264','-vf','scale=out_color_matrix=bt709,format=yuv420p','-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709','-preset','veryfast','-crf','16','-threads','4','-g','60','-movflags','+faststart',target],{stdio:['pipe','ignore','inherit']})
 const finish=once(enc,'close')
 for(let f=0;f<180;f++){
  const rgba=frame(idx*180+f).data()
  await new Promise((resolve,reject)=>enc.stdin.write(rgba,e=>e?reject(e):resolve()))
 }
 enc.stdin.end();const [code]=await finish;if(code!==0)throw new Error('Encoder exited with code '+code)
 console.log(target,Math.round((Date.now()-start)/100)/10+' seconds')
 }
 for(const i of indexes)await part(i)
}
