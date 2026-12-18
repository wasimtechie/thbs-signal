/* Signal. 14 chapters × 12 beats, 30 frames per second. Vector animation in 1920×1080. */
import {createCanvas, Path2D, loadImage} from '@napi-rs/canvas'
import {readFileSync,writeFileSync} from 'node:fs'
import {getSnapshot} from '../monitoring/demo-data.js'
const drill=JSON.parse(readFileSync('drill.json'))
const latency=JSON.parse(readFileSync('latency.json'))
const scores=JSON.parse(readFileSync('comparison.json'))
const runs=JSON.parse(readFileSync('triage.json'))
const sample=getSnapshot('24h','production',Date.parse(drill.replay_at))
const phrase=JSON.parse(readFileSync('../monitoring/public/needle-training-example.jsonl','utf8').split('\n')[0])
const hero=await loadImage('../monitoring/public/assets/hero.jpg')
const W=1920,H=1080, PI=Math.PI, tau=2*PI, {sin,cos,pow,min,max,abs,sqrt,floor,round}=Math
const ink='#111713',dark='#070b0b',lime='#d1ff85',acid='#bdff52',white='#f6f9f2',mist='#adb6b2',muted='#58625d',line='#d9ded8',green='#468135',amber='#ffbc63',red='#ff7058',lav='#b1a1ff',mint='#68ebc3',blue='#6b66e6'
const main=createCanvas(W,H);let c=main.getContext('2d'),t,T,j
const sat=x=>min(1,max(0,x)),lerp=(x,y,p)=>x+(y-x)*p,quad=x=>x*x*(3-2*x),prog=(a,b,v=t)=>sat((v-a)/(b-a)),ease=(a,b,v=t)=>quad(prog(a,b,v)),out=(a,b,v=t)=>1-pow(1-prog(a,b,v),4),osc=(x)=>sin(x)*.5+.5
const rgb=(h,a)=>{let n=parseInt(h.substr(1),16);return 'rgba('+(n>>16)+','+((n>>8)&255)+','+(n&255)+','+sat(a)+')'}
function group(f){c.save();f();c.restore()}
function opacity(a,f){if(a<=.001)return;group(()=>{c.globalAlpha*=sat(a);f()})}
function place(x,y,s,r,f){group(()=>{c.translate(x,y);c.rotate(r);c.scale(s,s);f()})}
function focal(x,y,s,r,f){place(x,y,s,r,()=>{c.translate(-x,-y);f()})}
function enter(start,fn,dy=55,duration=.73){let p=out(start,start+duration);if(p<.001)return;opacity(ease(start,start+duration*.68),()=>{c.translate(0,(1-p)*dy);fn(p)})}
function gradient(g,colors){colors.forEach((v,i)=>Array.isArray(v)?g.addColorStop(v[0],v[1]):g.addColorStop(i/(colors.length-1),v));return g}
function linear(x,y,X,Y,...colors){return gradient(c.createLinearGradient(x,y,X,Y),colors)}
function box(x,y,w,h,fill,r=0,stroke=null,sw=1){
 if(w<=0||h<=0)return
 c.beginPath();if(r)c.roundRect(x,y,w,h,min(r,w/2,h/2));else c.rect(x,y,w,h)
 paint(fill,stroke,sw)
}
function paint(fill,stroke,sw=1){if(fill){c.fillStyle=fill;c.fill()} if(stroke){c.strokeStyle=stroke;c.lineWidth=sw;c.stroke()}}
function dot(x,y,r,f,s,sw=1){if(r<.01)return;c.beginPath();c.arc(x,y,r,0,tau);paint(f,s,sw)}
function glow(x,y,r,h,a=.5,ratio=1){if(r<1||a<=0)return;group(()=>{c.translate(x,y);c.scale(1,ratio);const g=gradient(c.createRadialGradient(0,0,0,0,0,r),[rgb(h,a),[.34,rgb(h,a*.53)],[.68,rgb(h,a*.13)],rgb(h,0)]);box(-r,-r,2*r,2*r,g)})}
function strokePath(pts,color,w=2,close=false,fill=null){if(!pts.length)return;c.beginPath();c.moveTo(...pts[0]);for(let k=1;k<pts.length;k++)c.lineTo(...pts[k]);if(close)c.closePath();c.lineJoin='round';c.lineCap='round';paint(fill,color,w)}
const rule=(x,y,X,Y,h,w=1)=>strokePath([[x,y],[X,Y]],h,w)
function arc(x,y,r,start,end,color,w){c.beginPath();c.arc(x,y,r,start,end);c.lineCap='round';paint(null,color,w)}
function clip(x,y,w,h,r,fn){group(()=>{c.beginPath();c.roundRect(x,y,w,h,r);c.clip();fn()})}
function type(size,weight,face,tracking){c.font=(weight===550?500:round(weight/100)*100)+' '+size+'px "'+face+'"';c.letterSpacing=tracking+'px'}
function txt(str,x,y,size,color=ink,weight=500,kern=-.035,align='left',face='Helvetica Neue',maxWidth=9999){
 str=String(str);type(size,weight,face,kern*size);c.textBaseline='alphabetic';c.textAlign=align;c.fillStyle=color;c.fillText(str,x,y,maxWidth)
}
function width(str,size,weight=500,kern=-.035,face='Helvetica Neue'){type(size,weight,face,kern*size);return c.measureText(String(str)).width}
const mono=(s,x,y,z=20,h=muted,align='left',k=.055)=>txt(s,x,y,z,h,500,k,align,'Menlo')
function chip(s,x,y,bg,fg,size=22,point=false,pad=19){const w=width(s,size,550,-.012)+pad*2+(point?size:0),h=size*1.95;box(x,y,w,h,bg,h/2);if(point)dot(x+pad+size*.21,y+h/2,size*.2,fg);txt(s,x+pad+(point?size:0),y+h/2+size*.34,size,fg,550,-.012);return w}
function card(x,y,w,h,r=26,color='#ffffff',edge='#dfe5dc',shadow=.23){
 if(shadow){for(let i=1;i<=9;i++){let p=i/9;box(x-22*p,y+6-3*p,w+44*p,h+45*p,rgb('#223626',shadow*(1-p)*.057),r+24*p)}}
 box(x,y,w,h,color,r,edge,1.7)
}
function pearl(mirror=false){
 box(0,0,W,H,linear(0,0,W,H,'#fcfdf9','#f1f4f0','#e0e9e2'))
 glow(mirror?150:1650,820,840,'#c3e6b1',.45)
 glow(mirror?1050:180,120,760,'#ffffff',.85)
}
function shadowbase(h=lime,x=1460,y=480){
 box(0,0,W,H,linear(0,0,W,H,'#101818','#070a0c','#0a0f10'))
 glow(x,y,940,h,.12);glow(1000,1090,1100,'#54a9a3',.08,.46)
}
function grid(x0=0,y0=0,w=W,h=H,alpha=.13,darkMode=true,step=54){
 const color=rgb(darkMode?'#e0ffdb':'#173d31',alpha)
 c.fillStyle=color;for(let y=y0;y<y0+h;y+=step)for(let x=x0;x<x0+w;x+=step)c.fillRect(x,y,2,2)
}
function signal(x,y,w,h,color,sw,pct=1){const points=[[0,.53],[.25,.53],[.395,0],[.604,1],[.75,.53],[1,.53]];let pts=[]
 for(let i=0;i<points.length;i++){const [u,v]=points[i];if(u>pct){const [a,b]=points[i-1];pts.push([x+w*pct,y+h*lerp(b,v,(pct-a)/(u-a))]);break}pts.push([x+w*u,y+h*v])}
 strokePath(pts,color,sw);return pts.at(-1)}
function mark(x,y,s,glass=false,p=1){
 place(x,y,s/100,0,()=>{
  if(glass){
   glow(50,52,97,lime,.17);box(0,2,100,100,'#242c2c',28,'#7c8880',.55)
   box(0,0,100,100,linear(10,0,82,107,'#65706b','#121a1c','#050806','#252e25'),28,linear(0,0,100,100,white,'#36443e','#c2d4ab','#5c675c'),.85)
   box(2,2,96,96,linear(25,1,73,108,'#333e3b','#121716','#080d0b','#1e291d'),26,'#505959',.45)
   clip(3,3,94,94,25,()=>{box(-42+((T*.32)%1)*170-70,0,90,100,linear(-50+((T*.32)%1)*170-70,0,40+((T*.32)%1)*170-70,24,'#ffffff00','#ffffff11','#ffffff00'))})
   signal(20,32.5,60,37.5,rgb(lime,.13),12,p)
  } else box(0,0,100,100,'#161819',29)
  signal(20,32.5,60,37.5,lime,5.8,p)
 })
}
function stage(num,name,onDark=false){
 const col=onDark?white:ink;num=j
 mark(86,61,48);txt('Signal',149,99,39,col,650,-.065)
 rule(303,72,303,101,onDark?'#68736e':'#b3bcb3',1.5)
 mono(name.toUpperCase(),334,95,21,onDark?mist:muted)
 mono(String(num).padStart(2,'0')+'  /  12',1829,94,20,onDark?mist:muted,'right')
}
function heading(lines,x,y,size,color,start=.12,dy=1,kern=-.065){
 lines.forEach((s,i)=>{let at=start+i*.14;let p=out(at,at+.86)
 const [line,col]=typeof s==='string'?[s,color]:s
 if(p<=0)return
 clip(x-14,y+i*size*dy-size*.92,1910-x,size*1.17,0,()=>txt(line,x,y+i*size*dy+(1-p)*size*1.15,size,col,550,kern))
 })
}
function details(lines,x,y,col=muted,start=.83,size=35){lines.forEach((s,i)=>enter(start+i*.105,()=>txt(s,x,y+i*size*1.34,size,col,400,-.02),28))}
let seed=78;const rand=()=>{seed=seed*16807%2147483647;return seed/2147483647}
const particles=Array.from({length:570},()=>[rand(),rand(),rand(),rand()])
function dust(f=1,col=lime){for(const [a,b,d,e] of particles){
 const z=.3+((d+T*.058)%1)*1.8, x=960+(a-.5)*1750*z+sin(b*9+T*.6)*14,y=540+(b-.5)*962*z
 if(x<0||x>W||y<0||y>H)continue;dot(x,y,z*(e+.23),rgb(e>.72?col:white,f*(1-abs(z-1.2)/.9)*(.2+e*.6)))
}}
function waveform(x,y,w,h,progress=1,col=lime){
 const pts=[];let X,Y
 for(let a=0;a<=500*progress;a++){const p=a/500;X=x+p*w;const val=(p-.5)*12;Y=y+h*(.34*sin(2.2*val-.7*T)+.4*sin(1.16*val+T*2)+.24*sin(6*val+T*1.6))*Math.exp(-val*val/3);pts.push([X,Y])}
 for(let m of [50,22,10,4])strokePath(pts,rgb(col,4/m*.78),m)
 if(progress>0&&progress<1){glow(X,Y,90,col,.9);dot(X,Y,7,white)}
}
function weave(x,y,r,os,amount=1,mode=0){
 // Perspective-projected twisted ribbon, with fine individual strands and traveling highlights.
 const theta=os*.31, sx=sin(theta),cx=cos(theta)
 place(x,y,r/450,-.36+os*.066,()=>{
 for(let i=0;i<76;i++){
  let pts=[],q=i/75, k=2*q-1
  for(let a=0;a<=220;a++){
   const u=a/220*tau, twist=3*u+os*.67, zt=k*132
   const rr=436+zt*cos(twist)+47*sin(3*u+os*.81)
   const X=rr*cos(u),Y=rr*sin(u),Z=zt*sin(twist)+140*sin(2*u+os*.94)
   const A=Y*.75+Z*.66, B=Z*.75-Y*.66, dx=X*cx+B*sx, dz=B*cx-X*sx
   const per=1480/(1480+dz)
   pts.push([dx*per,A*per])
  }
  const pal=mode?[lav,mint,white,lime,'#689b9f']:[mint,lime,'#eeffcc',acid,'#679fa1']
  let h=linear(-530,-180,410,260,...pal)
  opacity((.25+.43*pow(abs(k),3)+.51*pow(osc(q*19+os*1.5),12))*amount,()=>{
   strokePath(pts,h,i%10===0?2:1.12);if(i%4===0){let pos=(floor(os*26+i*73))%220,pt=pts[pos];dot(pt[0],pt[1],2.5,white)}
  })
 }
 })
}
function titleShot(end){
 const p=out(.08,2.3),shift=end?1:out(2.42,3.6)
 shadowbase(lime,920,502)
 const s=end?6.5+t:t
 opacity(end?.93:1,()=>{weave(964,540,lerp(970,532,p)+sin(t*.8)*36,s,1);glow(930,560,600,'#060c08',.99);glow(1040,530,580,'#050808',.98)})
 dust(.9)
 if(!end)opacity(1-ease(1.18,1.82),()=>waveform(0,540,W,237,out(.02,1.78)))
 const a=end?out(.05,1):out(.95,2.12)
 const size=lerp(351,176,shift), X=lerp(960,658,shift),Y=lerp(540,481,shift)
 opacity(a,()=>focal(960,520,.88+a*.12+.012*t,-.12*(1-a),()=>{
  mark(X-size/2,Y-size/2,size,true,end?1:out(1,2.13))
  if(shift>0) clip(X+size/2+6,303,710,368,0,()=>txt('Signal',798-(1-shift)*554,552,213,white,650,-.055))
  opacity(ease(end?.58:3.05,end?1.4:3.99),()=>{
    txt(end?'From warning to recovery.':'Where did the fault begin?',960,689,55,white,450,-.048,'center')
  })
 }))
 if(!end)opacity(1-ease(1.1,1.48),()=>{for(const i of [-1,1]){let p=prog(i<0?.1:.45,1.5);arc(960,540,180+p*415,0,tau,rgb(lime,(1-p)*.3),2)}})
 if(end)opacity(ease(4.85,5.99),()=>box(0,0,W,H,dark))
}
function smallIcon(name,x,y,size,col){
 const paths={overview:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',layers:'M2 7l10 -5 10 5 -10 5z M2 12l10 5 10 -5 M2 17l10 5 10 -5',alert:'M2 20L12 3l10 17Z M12 10v4 M12 17v.3',trace:'M3 3h6v6H3z M15 9h6v6h-6z M15 18h6v5h-6z M6 9v10h9 M6 12h9',book:'M4 6q0 -3 3 -3h13v18H7q-3 0 -3 -3z M4 18q0 -3 3 -3h13 M8 8h8 M8 11h6',check:'M3 12l6 6 12 -13',bolt:'M14 2L4 14h7l-1 8 10 -13h-7Z',clock:'M12 6v6l4 2 M12 2a10 10 0 1 0 .01 0',arrow:'M3 12h17 M14 6l6 6 -6 6',file:'M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6 M9 16h6',upload:'M3 15v6h18v-6 M12 15V3 M6 9l6-6 6 6',search:'M17 17l5 5 M18 10a8 8 0 1 0 -16 0a8 8 0 0 0 16 0'}
 place(x,y,size/24,0,()=>{c.lineJoin='round';c.lineCap='round';c.strokeStyle=col;c.lineWidth=1.85;if(paths[name])c.stroke(new Path2D(paths[name]));else signal(1,5,22,14,col,2.2)})
}
export function frame(n){
 j=floor(n/180);T=n/30;t=T-j*6
 c=main.getContext('2d')
 c.resetTransform()
 c.globalAlpha=1
 c.globalCompositeOperation='source-over'
 const scenes=[()=>titleShot(false),overview,telemetry,network,access,fault,correlation,recovery,copilot,agents,mobile,training,pipeline,()=>titleShot(true)]
 group(scenes[j])
 const off=j>0&&t<.29?t:j<13&&t>5.71?t-6:null
 if(off!==null){
   // Continuous shutter crossing the cut, from right to left
   const v=off/.29,k=1-abs(v),cut=off<0?j+1:j
   // A brief wash of light links the bright and dark shots.
   if([2,7,9,11].includes(cut)){
     const g=cut===11?lav:lime
     opacity(quad(k),()=>box(0,0,W,H,linear(0,0,W,H,'#f7fff7',g,'#f1ffef')))
     const x=960+v*1540
     glow(x,570,840,white,.72*k,1.18)
     return main
   }
   // A travelling status line bridges the fault and its diagnosis.
   if([3,5,6,10].includes(cut)){
     const accent=cut===10?lav:cut===5?amber:cut===6?red:mint
     const scan=540+v*900
     opacity(quad(k),()=>box(0,0,W,H,'#090f0f'))
     opacity(quad(k),()=>{
       box(0,scan-420,W,840,linear(0,scan-420,0,scan+420,rgb(accent,0),rgb(accent,.14),rgb(accent,0)))
       const spread=100+pow(k,2)*1030
       glow(960,scan,1340,accent,.32,.054)
       rule(960-spread,scan,960+spread,scan,accent,2.5)
       rule(960-spread*.5,scan,960+spread*.5,scan,white,4)
       for(const d of [-1,1])for(let l=0;l<7;l++){
          rule(0,scan+d*(l*7+11),W,scan+d*(l*7+11),rgb(accent,(1-l/7)*.28),1)
       }
     })
     return main
   }
   if(cut===13){
     opacity(quad(k),()=>box(0,0,W,H,dark))
     const r=(1-k)*1290
     opacity(quad(k),()=>{glow(960,540,375,lime,.13);arc(960,540,max(r,1),0,tau,rgb(lime,.67),2)})
     return main
   }
   opacity(k*k*.74,()=>box(0,0,W,H,ink))
   group(()=>{c.translate(960-2320*v,540);c.rotate(.21)
    box(-1170,-940,2340,1880,linear(-1170,0,1170,0,'#1c252600','#141b1b','#111817','#0e1514','#17202100'))
    for(let n=0;n<23;n++)box(-690+n*60,-950,3+n*.26,1900,rgb(white,.032))
    box(-210,-980,420,1960,linear(-210,0,210,0,'#caff8600','#caff8642','#caff8600'));box(-18,-925,36,1850,lime)
   })
 }
 return main
}

function trend(nums,x,y,w,h,col,p=1,fill=.27,low=min(...nums),high=max(...nums)){
 const pts=nums.map((v,i)=>[x+i*w/(nums.length-1),y+h-(v-low)/(high-low||1)*h])
 clip(x-2,y-2,p*(w+3),h+4,0,()=>{
  if(fill)strokePath([...pts,[x+w,y+h],[x,y+h]],null,0,true,linear(0,y,0,y+h,rgb(col,fill),rgb(col,0)))
  strokePath(pts,col,4.2)
 })
 const k=prog(0,1,p)*(pts.length-1),a=pts[floor(k)],b=pts[Math.ceil(k)],X=x+p*w,Y=lerp(a[1],b[1],k%1)
 if(p>.01){dot(X,Y,13,rgb(col,.22));dot(X,Y,6,col,white,2)}
 return [X,Y]
}
function overview(){
 pearl()
 grid(10,0,W,H,.075,false)
 stage(1,'Overview')
 const sc=out(0,.95),push=ease(3.35,6.3)
 const big=['Applications.','Networks.','AI agents.']
 let ax=244
 for(let i=0;i<3;i++){
  const str=big[i],w=width(str,109,500,-.066)
  const x=ax
  enter(.1+i*.39,()=>txt(str,x,252-push*46,109,i===2?green:ink,500,-.066),60)
  ax+=w+34
 }
 const base=312+200*(1-sc)-47*push
 place(960,base,.91+sc*.09+push*.076,.028*(1-sc)-push*.005,()=>{
  c.translate(-854,0)
  card(-6,-6,1720,1052,40,'#e1e6e3','#c3cfc7',.85)
  clip(0,0,1708,1040,34,()=>{
   box(0,0,1708,1100,'#f6f7f3')
   box(0,0,245,1100,'#fff');rule(245,0,245,940,line)
   mark(27,34,47);txt('Signal',86,71,35,ink,650,-.06)
   rule(24,112,221,112,line)
   const nav=['Overview','Services','Incidents','Network inventory','Network operations','Network copilot','Applications','Agent monitoring','Knowledge Base','ServiceNow']
   nav.forEach((str,i)=>{
    const y=140+i*55
    if(i===0)box(14,y-9,218,49,linear(10,y-8,20,y+45,'#141a14','#304125'),15)
    smallIcon(['overview','layers','alert','layers','pulse','bolt','overview','trace','book','file'][i],28,y+5,22,i===0?lime:muted)
    txt(str,62,y+23,19,i===0?white:muted,500,-.014)
   })
   clip(267,22,1419,200,24,()=>{
    box(267,22,1419,200,'#0b0d0b')
    opacity(.9,()=>c.drawImage(hero,267,22,1419,237))
    txt('System overview.',310,123,68,white,500,-.062);chip('Sample data',312,149,'#353a36',white,19,true)
    chip('Last 24 hours',1475,102,'#2f3531',white,19)
   })
   ;['Request rate','Error rate','p95 latency','Uptime'].forEach((name,i)=>{
     const x=268+359*i,y=244
     enter(.48+i*.13,()=>{
       card(x,y,340,161,20,undefined,undefined,0)
       box(x+22,y+21,34,34,['#e7f7bf','#ffe5da','#eee6fe','#dbf3eb'][i],10)
       smallIcon(['pulse','alert','clock','check'][i],x+28,y+27,22,ink)
       txt(name,x+67,y+47,23,muted)
       const a=out(.58+i*.13,1.83+i*.13),v=[sample.summary.requests,sample.summary.errors,sample.summary.latency,+sample.summary.uptime][i]
       const str=(a*v).toLocaleString('en-US',{maximumFractionDigits:[0,2,0,2][i]})
       txt(str,x+24,y+121,52,ink,500,-.055)
       txt(['req/s','%','ms','%'][i],x+34+width(str,52,500,-.055),y+121,25,muted)
     },30)
   })
   card(268,426,902,356,21,'#fff',line,0)
   txt('Traffic overview',300,476,30,ink,600,-.04)
   txt('Requests per second',300,509,20,muted)
   for(let i=0;i<4;i++){rule(366,548+i*57,1121,548+i*57,line);mono(String(1500-500*i),347,555+i*57,16,muted,'right')}
   trend(sample.points.map(p=>p.requests),365,548,754,171,'#66963a',out(1.16,5.3),.42,0,1500)
   card(1191,426,495,356,21,'#fff',line,0)
   txt('Service health',1223,476,30,ink,600)
   const p=out(1,3.98)
   arc(1322,622,94,0,tau,'#edf0e8',27);arc(1322,622,94,-1.57,-1.57+p*5.13,'#98d156',27);arc(1322,622,94,3.7,3.7+p*.89,'#ffb072',27)
   txt('6',1322,638,52,ink,550,-.03,'center')
   ;['Healthy','Degraded','Down'].forEach((s,i)=>{dot(1461,573+i*47,6,['#91c657','#ffb072','#d3d9d4'][i]);txt(s,1481,580+i*47,21,muted);txt([5,1,0][i],1640,580+i*47,22,ink,550,0,'right')})
  })
 })
}
function telemetry(){
 shadowbase(lav,1420,600);dust(.43)
 stage(2,'Application telemetry',true)
 heading(['Why was','checkout',['slow?',lime]],96,351,117,white,.09,.95)
 details(['Follow one request through','metrics, traces and logs.'],102,739,mist,.96,36)
 const trace=sample.traces[0]
 enter(.86,()=>chip('Sample checkout',102,885,'#28332b',lime,23,true),20)
 const x=800,y=175,w=1007
 place(x+w/2,y+399,.92+.08*out(.03,1)+T*.0002,-.022*(1-out(0,1)),()=>{
  c.translate(-w/2,-399)
  const bg='#151c20',edge='#354146'
  card(0,0,w,301,36,bg,edge,0)
  mono('01    METRICS',43,57,22,lime)
  txt('Checkout latency',43,121,37,white)
  txt(sample.services[1].latency+' ms',w-45,121,51,white,550,-.045,'right')
  mono('P95',w-45,56,20,mist,'right')
  for(let i=0;i<3;i++)rule(44,164+i*49,w-47,164+i*49,'#293437')
  trend(sample.points.map(p=>p.latency),44,158,w-91,103,lime,out(.18,2.15),.18,100,255)
  enter(1.38,()=>{
    card(0,318,w,226,33,bg,edge,0)
    mono('02    TRACE',43,375,22,lav);mono(trace.id.slice(0,12).toUpperCase(),w-46,375,21,mist,'right')
    txt(trace.operation,43,443,44,white);txt(trace.duration+' ms',w-46,443,44,white,500,-.03,'right')
    box(43,477,920,23,'#2f333f',12);box(43,477,920*out(1.7,2.98),23,linear(43,0,963,0,'#7868e5',lav),12)
    dot(940,488,6,white)
  },95)
  enter(2.82,()=>{
    card(0,562,w,203,33,'#301f21','#623d3e',0)
    mono('03    CORRELATED LOG',43,619,22,'#ff9586')
    chip('ERROR',832,590,'#64362f','#ffb199',20,true)
    txt('Synthetic checkout dependency timed out',42,704,40,white,500,-.03)
  },92)
  for(const [i,v] of [307,554].entries()){
   const p=out(i?2.83:1.38,i?3.52:2.15)
   if(p>0){rule(12,v-35,12,v-35+70*p,lime,2);dot(12,v,7,lime);glow(12,v,50,lime,.44)}
  }
 })
}
const point=(a,b,u)=>a.map((v,k)=>lerp(v,b[k],u))
function freqLine(a,b,h,speed=1,delay=0,thickness=3){
 const p=out(delay,delay+.81);if(!p)return
 const end=point(a,b,p)
 strokePath([a,end],rgb(h,.105),thickness*6);strokePath([a,end],rgb(h,.65),thickness)
 for(let i=0;i<2;i++){
  const n=((T*speed*.51+i*.5)%1)*p,pt=point(a,b,n)
  const prev=point(a,b,max(0,n-.12))
  strokePath([prev,pt],linear(...prev,...pt,rgb(h,0),h),thickness*1.7)
  glow(pt[0],pt[1],38,h,.5);dot(...pt,4,h)
 }
}
function isoGrid(x,y,tilt=.5,step=122,col=mint,alpha=.105){
 for(let i=-20;i<=20;i++)for(let d of [-1,1]){
  let u=x+step*i;rule(u-1800,y-1800*tilt*d,u+1800,y+1800*tilt*d,rgb(col,alpha),1.3)
 }
}
function router(x,y,s,a,h=lime,fault=false,id=0){
 place(x,y,s,0,()=>{
 const cs=cos(a),sn=sin(a),slope=.529
 const proj=(X,Y,Z)=>[(X*cs-Y*sn),slope*(Y*cs+X*sn)-Z]
 function face(coords,f,stroke=null,w=1){strokePath(coords.map(p=>proj(...p)),stroke,w,true,f)}
 function horiz(x,y,w,d,z,f,stroke=null,sw=1){face([[x,y,z],[x+w,y,z],[x+w,y+d,z],[x,y+d,z]],f,stroke,sw)}
 function front(x,y,z,w,d,f,stroke=null,sw=1){face([[x,y,z],[x+w,y,z],[x+w,y,z+d],[x,y,z+d]],f,stroke,sw)}
 function side(x,y,z,w,d,f,stroke=null,sw=1){face([[x,y,z],[x,y+w,z],[x,y+w,z+d],[x,y,z+d]],f,stroke,sw)}
 const A=linear(-230,-50,200,90,'#101b20','#34403f','#63706c','#1b2325','#3b4b4c')
 const B=linear(-140,0,224,-130,'#1e2a2b','#53605f','#747f7a','#3a4648','#223032')
 const C=linear(-130,-60,140,100,'#3f4a49','#101819','#293336')
 const border='#94a39e'
 glow(0,75,375,h,fault?.62:.25,.55);glow(4,82,223,'#000000',.91,.52)
 for(let i=0;i<3;i++){
  const z=i===0?-58:i===1?-36:-23
  const height=i===0?18:i===1?9:57,wide=i===1?171:181,deep=i===1?109:120
  const bright=i===1?h:null
  front(-wide,deep,z,wide*2,height,bright||A,'#839390',.9)
  side(wide,-deep,z,deep*2,height,bright||C,'#60736f',1)
  horiz(-wide,-deep,wide*2,deep*2,z+height,bright||B,border,1.4)
  if(i===1){for(let k=-4;k<=4;k++)glow(...proj(k*38,110,-29),46,h,.26,.6)}
 }
 // Brushed aluminium top, rack vents, milled rails, recessed port bank
 for(let f=0;f<66;f++){
  const v=-112+f*3.41
  strokePath([proj(-176,v,35),proj(177,v,35)],rgb('#e3ffff',.055),.7)
 }
 horiz(-164,-101,328,202,36,linear(-144,-130,145,120,'#495957','#1a2627','#283337'),border,1)
 for(let i=-4;i<=4;i++){
  horiz(-148,i*17-4,38,7,36.4,'#090f0e','#63706b',.86)
  horiz(111,i*17-4,38,7,36.4,'#090f0e','#63706b',.86)
 }
 for(const i of [-1,1])for(const k of [-1,1]){dot(...proj(i*171,k*110,35),2.5,'#131c1c',border,.7)}
 let markpts=[[-66,1],[-35,1],[-15,-41],[12,42],[32,1],[66,1]].map(([u,v])=>proj(u,v,38))
 strokePath(markpts,rgb(h,.23),14);strokePath(markpts,h,7)
 for(let i=0;i<8;i++){
  let z=-13,u=-164+i*35
  front(u,120,z,29,35,'#080d0f','#a9b4b0',1.3);front(u+3,120,z+5,23,20,'#172123','#505e5d',1)
  for(let k=0;k<6;k++)front(u+6+3*k,120,z+9,1.3,5.8,'#bab89c')
  let light=sin(T*11+i*5+id)>-.3
  front(u+3,120,z+29,7,3.3,light?h:'#45584d')
  if(light)glow(...proj(u+8,121,z+30),14,h,.69)
 }
 for(let i=0;i<3;i++){
  const p=proj(137+i*13,121,4);dot(...p,3.9,h);glow(...p,18,h,.75)
 }
 for(let i=0;i<28;i++)side(181,-94+7*i,-13,3.6,34,'#0c1415','#384346',.72)
 strokePath([proj(-179,120,34),proj(180,120,34),proj(180,-118,34)],'#d2deda',1.49)
 opacity(.6,()=>glow(...proj(171,120,32),61,'#edfff8',.4,.15))
 if(fault){glow(0,-30,148,h,.18+.13*osc(T*6),.85)}
 })
}
function rings(x,y,r,h,aspect=.55){
 place(x,y,1,0,()=>{c.scale(1,aspect);for(let n=0;n<4;n++){
 let p=(T*.41+n*.25)%1;dot(0,0,r*(.28+.72*p),null,rgb(h,.61*(1-p)**1.5),1.5+2*(1-p))
 }})
}
function network(){
 shadowbase(mint,1260,502)
 opacity(.87,()=>isoGrid(1100,436+t*5,.52,168,mint,.093));dust(.65)
 glow(229,535,829,'#070e10',.96)
 stage(3,'Network operations',true)
 const p=out(0,1.3)
 heading(['See the',['connections.',lime]],94,398,113,white,.1,.97)
 details(['Map device topology.','Watch traffic and availability.'],100,618,mist,.75,34)
 let sx=101
 for(let [i,str] of ['SNMP polling','Traps','Syslog'].entries()){
  const x=sx
  enter(1.5+i*.46,()=>chip(str,x,775,'#263332',white,25,true))
  sx+=width(str,25,550,-.012)+84
 }
 const angle=.52+.17*sin(T*.7)
 focal(1320,524,.72+p*.23+.018*t,0,()=>{
 const pos=[[1326,278],[977,539],[1676,535],[1145,810],[1327,530],[1508,810]]
 for(let [k,[i,l]] of [[0,1],[0,2],[1,3],[2,5],[0,4]].entries())freqLine(pos[i],pos[l],k<4?lime:mint,1.1+k*.08,.35+k*.07)
 for(let [k,[x,y]] of pos.entries()){
  let h=k===0?mint:lime
  const Y=y+sin(t*1.88+k*2)*8
  const a=out(.04+k*.14,.99+k*.14)
  if(!a)continue
  opacity(a,()=>{
   rings(x,Y+46,206,h)
   router(x,Y-(1-a)*148,k===0?.75:.59,angle,h,false,k)
   let name=['Aggregation','Router 01','Router 02','Router 05','Router 03','Router 09'][k]
   let w=width(name,21,500,-.006)+44
   box(x-w/2,Y+110,w,43,'#101b1d',12,'#3f5552')
   txt(name,x,Y+139,21,white,500,-.006,'center')
  })
 }
 })
}
const stamp=(time)=>new Date(Date.parse(time)+19800000).toISOString().slice(11,19)
const r1=drill.group[0],r5=drill.group[1]
function fault(){
 const alert=ease(2.12,2.62)
 const h=alert>.5?red:amber
 shadowbase(h,1360,529);grid(16,8,W,H,.13);dust(.47,h)
 stage(4,'Fault detection   /   Lab simulation',true)
 const x=1350, y=530
 opacity(.7,()=>rings(x,y,664,h,.98))
 for(let k=0;k<100;k++){
  const a=t*.09+tau*k/100
  const p=430,d=k%5===0?28:10
  rule(x+p*cos(a),y+p*sin(a),x+(p+d)*cos(a),y+(p+d)*sin(a),rgb(h,k%5===0?.62:.23),2)
 }
 for(let k=0;k<2;k++)arc(x,y,408,k*PI+t*.4,k*PI+t*.4+.83,h,4)
 glow(x,y,528,h,.17)
 router(x,y+38-12*sin(t*1.6),1.64+.13*out(.02,.97),.17+.62*ease(-.5,6.5),h,true)
 enter(.2,()=>{mono(r1.device.toUpperCase(),103,274,27,h)})
 heading(['Two missed','polls.'],92,419,130,white,.11,.91)
 for(let i=0;i<2;i++){
  const a=i===0?.61:2.24,yy=634+97*i, col=i?red:amber
  enter(a,()=>{
    box(100,yy,685,81,'#192022',15,rgb(col,.49),1.5)
    dot(140,yy+41,8,col);glow(140,yy+41,38,col,.31)
    mono(stamp(r1.history[i][0]),169,yy+51,26,white)
    txt(i?'Incident opened':'First missed poll',365,yy+51,28,white,500,-.022)
    mono(i?'MAJOR':'PENDING',755,yy+48,18,col,'right')
  })
 }
 enter(3.05,()=>{smallIcon('alert',103,886,43,red);txt('Major incident',165,923,47,'#ff927e',500,-.032)})
 opacity(1-abs(alert-.5)*2,()=>box(0,0,W,H,rgb(red,.12)))
}
function correlation(){
 shadowbase(red,1014,530)
 opacity(.58,()=>isoGrid(962,491,0.44,164,'#d6cac0',.1))
 stage(5,'Root cause analysis   /   Lab simulation',true)
 enter(.09,()=>{txt('Two incidents.',92,258,99,white,550,-.064)})
 enter(.97,()=>txt('One suspected source.',740,258,99,'#ff987d',550,-.064))
 const x=960,y=464
 const b=[495,778],d=[1425,778]
 freqLine([x,y],b,red,1,.58,5);freqLine([x,y],d,lime,.84,.8,4)
 rings(x,y+20,346,red);router(x,y,1.04,.64+.12*sin(t),red,true)
 ;[[b,red,r5.device,'Major incident',1.12],[d,lime,'lab-router-06','Unaffected',1.33]].forEach(([[u,v],h,str,tag,at])=>{
  enter(at,()=>{router(u,v,.84,.62+.13*sin(t+.41),h,h===red);txt(str,u,v+157,35,white,500,-.028,'center');mono(tag.toUpperCase(),u,v+197,20,h,'center')},73)
 })
 enter(.1,()=>{
   rule(1145,470,1245,419,'#bcbab4',1.6);rule(1245,419,1320,419,'#bcbab4',1.6);dot(1145,470,5,red)
   txt(r1.device,1345,410,39,white,500,-.035);mono(stamp(r1.history[1][0])+'  IST',1346,451,22,mist)
 })
 enter(1.53,()=>{
   box(506,554,216,68,'#411f20',34,'#be594a',1.4)
   txt('+'+round(r5.delay)+' seconds',614,600,31,'#ffbaa5',550,-.024,'center')
 })
 enter(2.72,()=>{
   box(761,758,398,126,'#171c1d',30,'#75453e',1.5)
   mono('SUSPECTED SOURCE',960,802,21,'#ffa38d','center')
   txt(r1.device,960,855,42,white,550,-.04,'center')
 })
}
function recovery(){
 pearl(true);grid(0,0,W,H,.059,false);stage(6,'Incident replay   /   Lab simulation')
 heading(['Recovery confirmed.'],93,270,118,ink,.1)
 enter(.62,()=>{txt('Two consecutive replies close each incident.',101,344,40,muted,400,-.024)})
 const marks=['First missed poll','Incident opened','Reply received','Incident resolved']
 const colors=['#bb8223','#ce513d','#8069c3','#568b29']
 ;[r1,r5].forEach((r,i)=>{
  const y=411+i*281
  enter(.4+i*.21,()=>{
   card(102,y,1714,247,27,'#ffffff','#e2e5de',.34)
   txt(r.device,145,y+69,44,ink,550,-.045)
   const duration=round((Date.parse(r.history[3][0])-Date.parse(r.history[1][0]))/1000)
   enter(2.32+i*.26,()=>{
    txt(duration+' s  confirmed outage',1598,y+66,29,muted,450,-.03,'right')
    chip('Resolved',1620,y+30,'#e3f6ce',green,22,true,18)
   },18)
   rule(151,y+117,1701,y+117,'#dbe3da',4)
   let pp=out(.6+i*.19,3.86+i*.19)
   rule(151,y+117,151+pp*1550,y+117,linear(151,0,1750,0,'#dfb65f','#f57d60','#ae9afc','#94d35b'),5)
   r.history.forEach(([time,state],k)=>{
    let x=151+421*k, col=colors[k]
    enter(.56+k*.56+i*.22,()=>{
     dot(x,y+117,15,white,col,4);dot(x,y+117,7,col)
     mono(stamp(time),x+30,y+161,22,muted)
     txt(marks[k],x+30,y+205,31,ink,500,-.031)
    },15)
   })
  },45)
 })
 enter(3,()=>{smallIcon('check',111,995,32,green);txt('Control device  ·  lab-router-06 answered all 8 polls.',162,1022,28,green,500,-.02);mono('TIMES IN IST',1809,1020,20,muted,'right')},20)
}
function orb(x,y,s){
 place(x,y,s,-.15,()=>{
  glow(0,0,530,'#80eeb5',.28)
  glow(70,-40,375,'#baff69',.51)
  dot(0,0,242,linear(-110,245,105,-230,'#e3ffc4','#54dfb5','#095a50','#1f985c','#c3ff5d','#f3ffd5'),white,2)
  clip(-242,-242,484,484,242,()=>{
    glow(-169,-49,304,'#002429',1);glow(134,17,247,'#e6ff9d',.98)
    glow(121,93,170,'#edffec',.81);glow(65,164,192,'#6efbf9',.8)
    for(let k=0;k<140;k++){
     const h=k/139,points=[]
     for(let i=0;i<=132;i++){
      let u=tau*i/132,v=h*3.6+u*2+t*.91
      let r=227-(1+sin(v))*(38+29*sin(3*u+t*.38+h))
      points.push([r*cos(u),r*sin(u)])
     }
     strokePath(points,rgb(k>88?'#b2ffff':white,.09+.34*pow(osc(h*24-t*1.1),7)),k%10===0?1.8:.88)
    }
    arc(0,0,233,1.4+t*.91,2.88+t*.91,white,3)
    arc(0,0,235,4+t*.52,5.6+t*.52,lime,2)
  })
  for(let i=0;i<62;i++){
    let p=particles[i],u=p[0]*tau+t*.5,q=256+p[1]*94
    dot(q*cos(u),q*sin(u),.9+p[2]*2.1,rgb(white,osc(3*t+i)))
  }
 })
}
function copilot(){
 shadowbase(lime,495,634);dust(.9)
 stage(7,'Network copilot',true)
 const a=out(.02,1.1),b=ease(.67,1.97)
 orb(lerp(930,439,b),lerp(531,488,b),(.61+.50*a-.14*b)*(1+.043*sin(4*t)))
 enter(1.34,()=>{txt('Network copilot',441,840,58,white,500,-.052,'center')
 mono('LOCAL MODEL   /   READ ONLY',441,905,22,lime,'center')},40)
 enter(.85,()=>{
  const x=833,y=201,w=997
  card(x,y,w,641,41,linear(833,201,1750,834,'#29342f','#151d20','#172021'),'#4b5651',0)
  box(x+31,y+33,w-62,103,'#0d1211',24,'#48544d',1.4)
  smallIcon('search',x+66,y+67,34,lime)
  const q='Where is latency highest?', str=q.slice(0,Math.ceil(prog(.95,2.28)*q.length))
  txt(str,x+132,y+101,43,white,500,-.037)
  if(t<2.46)box(x+137+width(str,43,500,-.037),y+61,3,46,lime)
  dot(x+w-85,y+84,33,lime);smallIcon('arrow',x+w-103,y+66,36,ink)
  enter(2.05,()=>{
   mono('EVIDENCE',x+51,y+213,23,lime);txt('p95 SNMP response time',x+w-54,y+213,27,mist,450,-.02,'right')
   for(let i=0;i<3;i++){
    const item=latency.top[i], row=y+288+92*i
    enter(2.17+i*.16,()=>{
     txt(item.device,x+51,row,33,white,500,-.02)
     box(x+324,row-20,389,14,'#435149',7)
     box(x+324,row-20,(item.ms/20)*389*out(2.19+i*.16,3.52+i*.16),14,i===0?lime:'#85ac97',7)
     txt(item.ms.toFixed(2)+' ms',x+w-56,row,33,i===0?lime:white,500,-.01,'right')
    },24)
   }
  },20)
  enter(3.37,()=>{
   rule(x+50,y+521,x+w-48,y+521,'#454f49')
   smallIcon('bolt',x+51,y+560,34,lime)
   txt('Compare with the host’s ICMP response time.',x+108,y+588,34,white,400,-.025)
  },17)
  mono('LAB ROUTERS    /    10-MINUTE WINDOW',x+2,y+716,20,mist)
 },75)
}
function phone(x,y,scale,r){
 place(x,y,scale,r,()=>{
  c.translate(-195,-406)
  glow(200,440,520,'#6263ff',.21,.95)
  const metal=linear(0,0,402,780,'#555b6e','#eef0fc','#686f83','#292f3d','#cdd0db','#777785','#e3e3ec','#393b4b')
  box(-7,-3,404,831,metal,65,'#d6d6e1',2);box(-8,146,6,38,metal,3);box(-9,216,6,77,metal,3);box(-9,318,6,77,metal,3)
  box(394,241,10,122,metal,4)
  box(-3,1,396,821,'#000204',61,'#5e626a',1.4)
  clip(9,12,372,797,51,()=>{
   box(9,12,372,797,linear(12,83,356,780,'#f9fafc','#ecf0f9','#dee8fd'))
   txt('9:41',49,54,18,ink,650,-.018);box(133,26,122,35,'#07080c',21);dot(236,43,6,'#1a2539')
   for(let i=0;i<4;i++)box(285+5*i,52-4-i*3,3,4+i*3,ink,1)
   box(316,40,25,13,null,3,ink,1.5);box(318,42,19,9,ink,1.8)
   dot(53,110,16,blue);smallIcon('bolt',43,100,20,white);txt('Field Assist',79,119,25,ink,650,-.037)
   txt('Visit summary',36,195,40,ink,550,-.063)
   box(34,231,322,226,'#ffffff',23,'#d5dbea')
   mono('TRANSCRIPT',56,274,15,blue)
   ;['The job is complete','and the site is ready','for handover.'].forEach((s,i)=>enter(.65+i*.14,()=>txt(s,56,327+i*41,26,ink,400,-.016),14))
   const p=out(.5,1.9)
   for(let i=0;i<43*p;i++){
    let h=(7+abs(sin(i*3.6+1.6*t)+cos(i*1.2+t*2))*39)*sin(PI*(.08+i/51))
    box(46+i*7,553-h/2,4,h,linear(0,510,0,590,blue,'#ae8aff'),2)
   }
   enter(1.79,()=>{box(34,640,322,78,'#202837',20);dot(73,679,16,lime);smallIcon('check',62,668,22,ink);txt('Summary ready',104,688,25,white,500,-.02)},21)
   box(133,788,124,5,ink,3)
  })
 })
}
function mobile(){
 shadowbase(lav,470,560)
 opacity(.28,()=>weave(332,624,502,t+1,1,1));dust(.63,lav)
 stage(8,'Agent monitoring',true)
 const x=453+41*(1-out(.05,1))
 phone(x,582+323*(1-out(.05,1))+sin(t*1.5)*9,.974-.03*ease(1.8,5.5),-.16+.125*ease(-.1,6.5))
 const dx=776
 enter(.2,()=>mono('FIELD ASSIST     /     NEEDLE 3',dx,234,24,lav))
 heading(['Inside a model call.'],dx-3,344,102,white,.2)
 enter(.68,()=>{
   card(dx,406,1034,467,34,'#191c25','#454956',0)
   mono('INPUT',dx+44,473,23,lav)
   chip('Illustrative trace',dx+794,439,'#303549','#d4d5f9',20)
   const [a]=phrase.transcript.split(' and ')
   txt('“'+a+' and the site',dx+42,550,42,white,500,-.029)
   txt('is ready for handover.”',dx+42,604,42,white,500,-.029)
   rule(dx+46,653,dx+990,653,'#393d4b')
   enter(2.12,()=>{
    mono('EXTRACTED OUTPUT',dx+47,719,21,lav)
    dot(dx+62,790,16,lime);smallIcon('check',dx+49,777,26,ink)
    txt(phrase.expected,dx+100,808,55,white,500,-.04)
   },30)
   enter(2.75,()=>{
    rule(dx+574,693,dx+574,828,'#393d4b')
    mono('CONFIDENCE',dx+631,720,21,lav)
    const p=out(2.75,4.35)
    txt(round(p*80)+'%',dx+632,810,62,lime,500,-.043)
    arc(dx+916,762,49,0,tau,'#3a4044',12)
    arc(dx+916,762,49,-PI/2,-PI/2+tau*p*.8,lime,12)
   },30)
 },65)
 enter(3.33,()=>{smallIcon('trace',dx+3,936,32,lav);txt('visit.outcome',dx+57,963,31,white,500,-.014);mono('MOBILE TRACE',1808,962,19,mist,'right')},18)
}
function training(){
 pearl();grid(0,0,W,H,.068,false);stage(9,'Knowledge Base')
 heading(['Train. Test.',['Compare.',green]],90,389,122,ink,.06,.92)
 details(['Fine-tune Needle 3 locally.','Check both versions against','the same held-out examples.'],99,637,muted,.69,37)
 const dx=844
 enter(.32,()=>{
  card(dx,191,973,192,34,'#fff','#dee5de',.34)
  box(dx+35,228,118,118,'#e6f8c7',29)
  smallIcon('upload',dx+67,258,54,'#426224')
  txt('Visit examples',dx+191,274,42,ink,550,-.045)
  txt('26 training examples   /   12 held-out tests',dx+191,330,30,muted,450,-.02)
  chip('JSONL',dx+797,232,'#eef3e9',muted,22)
  box(dx+53,381,866*out(.51,1.63),6,'#8cc748',3)
 },65)
 enter(1.36,()=>{
   for(const x of [dx+235,dx+736]){
    strokePath([[dx+483,391],[dx+483,437],[x,437],[x,483]],'#7d967f',2.6)
    dot(x,437+46*((t*1.46)%1),5,green)
   }
 },0)
 for(const [i,m] of scores.entries()){
  let darkCard=i===1,x=dx+500*i,y=485,fg=darkCard?white:ink,sub=darkCard?'#bcc9bc':muted
  enter(1.58+.31*i,()=>{
    card(x,y,474,405,33,darkCard?linear(x,y,x+314,y+440,'#24342e','#101614'):'#fff',darkCard?'#273533':line,.22)
    smallIcon('layers',x+35,y+44,38,darkCard?lime:green)
    txt(['Original model','Trained candidate'][i],x+94,y+77,35,fg,500,-.041)
    rule(x+34,y+116,x+438,y+116,darkCard?'#414f49':line)
    mono('EXACT MATCHES',x+37,y+176,20,sub)
    enter(2.45,()=>{
     txt(m.matches+' / 12',x+35,y+272,82,darkCard?lime:ink,500,-.065)
     txt('Mean latency',x+38,y+355,28,sub,400,-.023)
     txt(m.latency+' ms',x+435,y+355,32,fg,500,-.026,'right')
    },15)
  },50)
 }
 enter(3.17,()=>mono('LOCAL TEST    /    SYNTHETIC VISITS',dx+10,966,21,muted),30)
}
function access(){
 pearl(true);grid(9,15,W,H,.074,false)
 stage(4,'Device access   /   Lab appliance')
 heading(['Inspect with',['read-only SSH.',green]],92,366,101,ink,.09,1)
 details(['Discover approved devices.','Check connected interfaces','without changing settings.'],99,586,muted,.8,36)
 const y=231, x=894
 enter(.36,()=>{
  card(x,y,922,595,37,linear(x,y,x+900,y+580,'#24312e','#121b1c','#0c1114'),'#5e6e6c',.77)
  mono('DEVICE ACCESS',x+59,y+81,23,lime)
  chip('Read only',x+690,y+40,'#304437',lime,22,true)
  rule(x+53,y+123,x+872,y+123,'#48534d',1.7)
  txt('lab-access-01',x+56,y+204,55,white,500,-.042)
  mono('SNMPv3    /    CDP    /    LLDP',x+59,y+256,21,mist)
  const q='show ip interface brief',k=round(q.length*prog(1.3,2.7))
  mono('›',x+57,y+352,37,lime)
  mono(q.slice(0,k),x+96,y+348,30,white,'left',.015)
  if(t<3.1)box(x+96+k*18.6,y+319,3,34,lime)
  ;['Interface','Status','Protocol'].forEach((name,i)=>{
   let X=x+[60,395,675][i]
   enter(2.69,()=>mono(name.toUpperCase(),X,y+418,19,mist),15)
   for(let n=0;n<2;n++)enter(2.9+n*.21,()=>{
    if(i)dot(X+8,y+467+n*59,6,lime)
    mono(i?'up':'Eth'+(n+1),X+(i?32:0),y+477+n*59,26,i?lime:white)
   },20)
  })
 },72)
 enter(1.15,()=>{
  for(let i=0;i<8;i++){
   let k=prog(1.14+i*.12,1.56+i*.12)
   box(103+i*56,795,46,10,'#d6e3d3',6);box(103+i*56,795,46*k,10,green,6)
  }
  txt('8 approved diagnostic commands',102,866,32,ink,500,-.025)
 },12)
 enter(3.13,()=>{
  card(1060,791,636,119,26,'#ffffff','#d5e1d7',.49)
  dot(1129,850,34,'#ddf7b8');smallIcon('check',1108,829,42,green)
  txt('Both interfaces are up',1194,865,38,ink)
 },58)
}
function badgeOrb(x,y,r,h,kind){
 place(x,y,r/100,0,()=>{
   for(let i=7;i>=1;i--)dot(0,22,99+3*i,'#132a1907')
   dot(0,0,100,linear(-88,-69,71,87,'#f3fff5','#909994','#d9dcd9','#fafafa','#9aaea9'),white,1)
   dot(0,0,93,linear(-70,-80,40,100,'#31443b','#0d1213','#1d2525'),'#6f786e',2)
   glow(0,37,85,h,.35)
   for(let i=0;i<3;i++)arc(0,0,83,t*1.54+i*tau/3,t*1.54+i*tau/3+1.32,h,1.8)
   smallIcon(kind,-41,-41,82,h)
 })
}
function agents(){
 pearl();stage(9,'AI agents   /   Model run history')
 heading(['Who reviewed the evidence?'],97,277,104,ink,.1,.99)
 const a=441,b=1466,y=491
 for(let i=0;i<2;i++){
  const h=i?blue:green, x=i?b:a, ink2=i?lav:lime
  const yy=y+sin(1.95*t-i*1.34)*6
  enter(.32+.91*i,()=>{
   badgeOrb(x,yy,111,ink2,i?'search':'trace')
   txt(runs[i].name,x,690,45,ink,550,-.045,'center')
   mono(runs[i].tokens+' TOKENS',x,746,23,h,'center')
  })
 }
 const p=out(.61,2.33)
 opacity(p,()=>{
   for(let k=0;k<42;k++){
    const pts=[]
    for(let i=0;i<=80*p;i++){
     let u=i/80,dist=sin(PI*u)
     pts.push([575+755*u,y+dist*(55*sin(u*6.7+1.2*t+k*.058)+.99*(k-20))])
    }
    strokePath(pts,linear(550,0,1360,0,'#64ae42','#279789','#8166e7'),1.1)
    let q=pts[floor((pts.length-1)*((t*.73+k*.239)%1))]
    if(q&&k%4===0)dot(...q,3,white)
   }
   smallIcon('arrow',1317,y-18,43,blue)
   mono('DELEGATED REVIEW',951,385,21,muted,'center')
 })
 const sum=key=>runs.reduce((n,a)=>n+a[key],0)
 enter(2.47,()=>{
  card(151,818,1618,176,31,'#17211e','#44504a',.56)
  ;[['Model calls',String(sum('calls'))],['Total tokens',String(round(sum('tokens')*out(2.52,3.79)))],['Estimated model fees','$'+sum('cost').toFixed(2)]].forEach(([label,n],i)=>{
    const x=213+i*528
    if(i)rule(x-67,857,x-67,954,'#40534b',2)
    txt(label,x,884,30,mist,400,-.021);txt(n,x,957,58,lime,500,-.035)
  })
 },61)
}
function pipeline(){
 shadowbase(mint,916,490);dust(.56)
 grid(0,0,W,H,.1)
 stage(12,'Platform health   /   Integrations',true)
 heading(['From telemetry to a ticket.'],96,270,105,white,.07)
 const a=[103,384],b=[103,703],z=[951,631]
 enter(.31,()=>{
 for(let i=0;i<2;i++){
  const [x,y]=i?b:a,h=i?lav:lime
  freqLine([x+397,y+90],z,h,1.39,.62+i*.19,3)
  card(x,y,465,195,27,linear(x,y,x+395,y+195,'#1b2627','#0c1114'),'#455858',0)
  smallIcon(i?'pulse':'layers',x+36,y+34,52,h)
  txt(i?'Prometheus':'Kafka',x+115,y+77,46,white,500,-.041)
  txt(i?'Exporter health':'Consumer lag',x+38,y+151,32,mist,400,-.018)
  for(let k=0;k<9;k++){
   let ht=11+32*osc(k*17+i+t*3)
   box(x+311+k*13,y+153-ht,7,ht,h,4)
  }
 }
 },66)
 opacity(ease(.45,1.08),()=>{
   rings(...z,336,mint,1)
   mark(z[0]-102,z[1]-102,204,true,out(.6,1.67))
   txt('Signal',z[0],826,51,white,650,-.048,'center')
 })
 opacity(ease(2,2.48),()=>{
  freqLine([1053,631],[1340,631],lime,.91,1.96,3)
  mono('MCP',1196,593,23,lime,'center')
 })
 enter(2.07,()=>{
  const x=1335,y=377
  card(x,y,489,512,35,linear(x,y,x+450,y+545,'#24362d','#141c1d'),'#567565',0)
  chip('Developer sandbox',x+38,y+39,'#374e3d',lime,22,true)
  txt('ServiceNow',x+37,y+169,61,white,500,-.05)
  rule(x+39,y+219,x+442,y+219,'#4a6257')
  enter(2.92,()=>{
    mono('TICKET PREVIEW',x+39,y+283,21,mist)
    smallIcon('file',x+36,y+323,50,lime)
    txt('Field Assist',x+114,y+364,43,white,500,-.04)
    txt('Synthetic incident',x+40,y+449,32,mist,400,-.018)
  },34)
 },75)
}
