// Signal | "Return Path" • 120 BPM • 42 bars, 4/4
// Entirely synthesised here. Run node launch/score.mjs to rebuild the stereo mix.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rate = 48000, frames = rate * 84, tau = Math.PI * 2;
const channel = () => new Float32Array(frames);
const pair = () => [channel(), channel()];
const dry = pair(), bed = pair(), room = pair(), echo = pair(), duck = channel();
let seed = 0xb432a1;
const rnd = () => (seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296;
const noise = () => rnd() * 2 - 1;
const hz = note => 440 * 2 ** ((note-69)/12);
const index = t => Math.round(t*rate);
const dec = t => Math.exp(-1 / (rate*t));
const lp = freq => 1 - Math.exp(-tau * freq / rate);
const pan = p => [Math.sqrt(1-p), Math.sqrt(1+p)];
const len = (start, t) => Math.min(index(t), frames-start);
const lut = new Float32Array(32769);
for(let i=0; i<lut.length; i++) lut[i] = Math.sin(tau*i/32768);
function sin(phase) {
  const x = phase*32768, i = Math.floor(x), a = i&32767;
  return lut[a]+(x-i)*(lut[a+1]-lut[a]);
}

// Two slightly wandering oscillators on opposite sides of each chord tone.
function cloud(at, note, sustain, gain, place) {
  const a = index(at), release = 1.14, n = len(a, sustain+release);
  const [l,r] = pan(place), step = hz(note)/rate;
  let x = rnd(), y = rnd(), z = rnd(), th = rnd(), slow = .1+rnd()*.15;
  const spread = 0.002 + rnd()*.002, opening = .32+rnd()*.35;
  for (let j=0; j<n; j++) {
    const t = j/rate, i = a+j;
    const env = gain*Math.min(1,t/opening)*Math.min(1,(sustain+release-t)/release);
    const m = sin(th+t*slow), h = .08 + .12*(.5+.5*m);
    x += step*(1+spread+.0008*m);
    y += step*(1-spread+.00065*sin(z+t*.25));
    z += step;
    const centre = sin(z)*.25;
    const one = sin(x)+.32*sin(2*x)+h*sin(3*x)+.07*sin(4*x)+h*.36*sin(5*x);
    const two = sin(y)+.32*sin(2*y)+h*sin(3*y)+.07*sin(4*y)+h*.36*sin(5*y);
    const left = env*l*(centre + .62*one + .25*two);
    const right = env*r*(centre + .62*two + .25*one);
    bed[0][i] += left; bed[1][i] += right;
    room[0][i] += left*.3; room[1][i] += right*.3;
  }
}

// Felt attack and a chiming pair of tines. Shorter notes accent the off-beats.
function key(at, note, gain, p=0, tail=.29, send=.25, air=.5) {
  const a=index(at), n=len(a,tail*6), pitch=hz(note)/rate;
  const [l,r]=pan(p);
  const d=dec(tail), bright=dec(.052+tail*.26), click=dec(.014), detune = .0018+rnd()*.002;
  let e=gain, b=air, c=1, ph=0, attack = .004+rnd()*.007;
  for(let j=0; j<n; j++){
    const i=a+j;
    ph += pitch*(1+.007*c);
    const hammer = .095*c*(sin(7.03*ph)+noise()*.32);
    const tine = b*(.69*sin(2.001*ph)+.27*sin(3.006*ph)+.18*sin(4.015*ph)+.15*sin(5.032*ph));
    const body = .72*sin(ph+.048*b*sin(2*ph))+.109*sin(2*ph)+hammer+tine;
    const amplitude=e * Math.min(1,j/(rate*attack));
    const vl = (body + .28*sin(ph*(1-detune)))*amplitude*l;
    const vr = (body + .28*sin(ph*(1+detune)))*amplitude*r;
    bed[0][i]+=vl; bed[1][i]+=vr;
    room[0][i]+=vl*.52; room[1][i]+=vr*.52;
    echo[0][i]+=vl*send; echo[1][i]+=vr*send;
    e*=d; b*=bright; c*=click;
  }
}

function bass(at, midi, gate, gain) {
  const a=index(at), n=len(a,gate+.095), step=hz(midi)/rate;
  let ph=0, b=1, bright=dec(.096);
  for(let j=0;j<n;j++){
    const i=a+j, t=j/rate;
    const env=gain*Math.min(1,t/.012)*Math.min(1,(gate+.095-t)/.095);
    ph+=step*(1+.022*b*b);
    const v=env*(sin(ph)+(.31+.25*b)*sin(2*ph)+(.15+.12*b)*sin(3*ph)
      +.089*sin(4*ph)+.08*b*sin(5*ph)+.1*sin(ph*1.005));
    const body = v/(1 + Math.abs(v)*.75);
    bed[0][i]+=body; bed[1][i]+=body;
    b*=bright;
  }
}

function kick(at, gain=1, impact=false) {
  const a=index(at), n=len(a,impact?2.45:.48);
  const body=dec(impact?.47:.119), drop=dec(impact?.1:.032), transient=dec(.005);
  let x=0, b=1, d=1, tap=1;
  for(let j=0;j<n;j++){
    const i=a+j,t=j/rate;
    x+=(impact?36.7+d*42+tap*90 : 48.7+77*d+158*tap)/rate;
    const v=gain*(.63*Math.min(1,t/.002)*b*(sin(x)+.17*sin(2*x)+.21*d*sin(3*x))+.132*tap*noise())
      *Math.min(1,(n-j)/(rate*.034));
    dry[0][i]+=v; dry[1][i]+=v;
    duck[i]=Math.max(duck[i],Math.min(.61,gain*.58)*Math.min(1,t/.003)*Math.max(0,1-t/.23)**2);
    d*=drop; b*=body; tap*=transient;
  }
}

function hats(at,gain,p,tail=.022) {
  const a=index(at), n=len(a,tail*7), [l,r]=pan(p), d=dec(tail);
  let v=0, low=0, mid=0;
  for(let j=0;j<n;j++){
    const i=a+j, t=j/rate;
    v+=.76*(noise()-v);
    low+=.51*(v-low);
    mid+=.24*(low-mid);
    const z=gain*(v-low+.55*(low-mid)+.12*sin(t*7291)*sin(t*1683))*Math.min(1,t/.0012);
    dry[0][i]+=z*l; dry[1][i]+=z*r;
    room[0][i]+=z*l*.2; room[1][i]+=z*r*.2;
    gain*=d;
  }
}

function clap(at,gain) {
  const a=index(at), n=len(a,.38);
  for(let ch=0;ch<2;ch++){
    let hi=0, lo=0, e=0, ring=1;
    const d=dec(.051), r=dec(.038), flutter=dec(.007), lag=ch*43;
    for(let j=0;j<n;j++){
      const i=a+j,t=j/rate;
      if(j===lag||j===540+lag||j===1035+lag) e=1;
      hi+=.43*(noise()-hi);
      lo+=.127*(hi-lo);
      const v=gain*(.4*e*(hi-lo)+.151*ring*(sin(187*t)+.46*sin(359*t)))*Math.min(1,t/.002);
      dry[ch][i]+=v; room[ch][i]+=v*.5;
      e*=j<1035+lag?flutter:d; ring*=r;
    }
  }
}

// Stereo reverse swells, with exponentially moving cutoffs.
function wind(at, duration, gain, rise) {
  const a=index(at),n=len(a,duration);
  for(let ch=0;ch<2;ch++){
    let x=0,y=0,z=0,w=0;
    for(let j=0;j<n;j++){
      const i=a+j,u=j/n,f=rise?u:1-u;
      const v=lp((ch===0?350:305)*15**f);
      x+=v*(noise()-x);
      y+=v*(x-y);
      z+=v*.34*(y-z);
      w+=v*.18*(z-w);
      const env=Math.min(1,j/710,(n-j)/680)*f*f;
      const sample=gain*env*(y-w);
      bed[ch][i]+=sample; room[ch][i]+=.8*sample;
    }
  }
}

// B minor with an extended D major return. Inner voices mostly move by a step.
const voicings={
  b:[35,54,57,61,62,66], g:[31,55,59,62,66,69], d:[38,54,57,62,64,69],
  a:[33,52,57,59,61,64], e:[40,55,59,62,64,66], f:[30,54,57,61,64,69],
  s:[33,52,57,59,62,64], c:[37,52,57,61,64,69], t:[30,54,58,61,64,66],
  x:[35,54,59,61,64,69], m:[35,55,59,62,66,69],
};
const bars='bbg daa bgd fas dgf bxm ebt dcb gfa efs bgd eaa gsa ddd'.replaceAll(' ','');
const strength=[.67,.48,.75, .79,.85,.89, 1,.98,1, 1,.97,.96,
  .94,.9,.78, .42,.54,.48, .61,.7,.75, 1,1,.95, 1,.98,.94, .75,.86,.97, .89,.9,.98, .95,.97,1,
  1,1,1, .79,.48,.25];
for(let bar=0;bar<bars.length;bar++){
  const at=bar*2, [low,...chord]=voicings[bars[bar]], v=strength[bar];
  const groove=bar>=3&&bar<15 || bar>=21&&bar<39;
  const full=groove && bar>=6 && bar!==14 && bar!==27;
  const sparse=!groove;
  if(bar>=40) continue;
  for(let k=0;k<chord.length;k++) {
    cloud(at+.021*k, chord[k], bar===39?4.02:1.88, (.049+.037*v)*(k===4?.55:1), [-.53,.38,-.24,.44,-.14][k]);
    if(k<=2) key(at+.019*k,chord[k],.060*v, -.36+k*.36,bar===39?.98:.45,.1,.39);
  }
  if(sparse) bass(at,low,bar===39?2.5:1.76,bar===39?.27:.19);
  else {
    bass(at,low,.62,.345);
    bass(at+.75,low,.33,.285);
    bass(at+1.25,low,.37,.328);
    if(bar%3!==2) bass(at+1.75,low+(bar%2?12:7),.135,.188);
  }
  if(groove) {
    kick(at,.9);
    if(full) kick(at+.5,.82);
    kick(at+1,.87);
    if(bar%3!==2) kick(at+1.5,.8);
    if(bar%6===4) kick(at+1.757,.43);
    clap(at+.504,full?.93:.57);
    if(bar!==11&&bar!==14&&bar!==38) clap(at+1.507,.83);
    for(let k=0;k<8;k++) {
      if(bar%3===2&&k>5) break;
      hats(at+k*.25+(k%2?.006:0), (k%2?.131:.055)*v*(.92+.17*rnd()), (k%2?1:-1)*.36,k%4===3?.052:.019);
      if(full&&k%2===0) hats(at+k*.25+.136,.044+rnd()*.025,noise()*.64,.014);
    }
  }
  // Alternating bell figure above an answering lower part.
  const cells=(bar%3===1)?[1,2,4,3,1,4,2,3]:[0,2,3,4,1,2,4,2];
  for(let k=0;k<8;k++){
    if(bar<2||bar===39||bar===15) continue;
    if(bar%3===2 && k>5) continue;
    if(sparse&&k%2===0&&bar<19) continue;
    const t=at+k*.25+(k%2?.007:0)+rnd()*.005;
    const amp=v*[.086,.098,.075,.115,.061,.092,.099,.074][k];
    key(t,chord[cells[k]] + (k===3&&bar%2?12:0),amp,Math.sin(t*2.8)*.61,.146,.32,.72);
    if((bar===20||bar===38||bar===11||bar===14||bar===29)&&k<6) {
      key(t+.124,chord[cells[7-k]]+12,.043,.44,.083,.32,.68);
    }
    if(full && (k===1 || k===4 || (bar>=21 && k===6))){
      key(t+.126,chord[cells[7-k]]+24,.024,Math.sin(2.5*t)*.72,.043,.35,.9);
    }
  }
}

// Logo phrase and lead melody, expressed in eighth notes. D – A – E – F♯.
function line(bar,notes,vol=1) {
  for(const [beat,pitch,sustain] of notes) {
    const at=bar*2+beat*.25;
    key(at,pitch,.166*vol,noise()*.11,sustain,.32,.53);
    key(at+.017,pitch-12,.052*vol,-.24,sustain*1.26,.11,.22);
  }
}
const call=[[0,74,.48],[3,69,.27],[5,76,.32],[8,78,.73],[14,76,.21],[16,74,.53],[19,71,.49]];
const answer=[[0,69,.56],[3,66,.35],[6,69,.32],[8,71,.39],[11,74,.32],[14,76,.45],[18,73,.48]];
line(0,call,.95);
line(3,answer,.76);
line(6,call,.86);
line(9,[[0,73,.4],[3,69,.33],[6,66,.35],[8,71,.56],[14,69,.21],[16,76,.54]],.84);
line(12,[[0,74,.52],[3,76,.28],[5,78,.43],[8,79,.35],[11,78,.43],[14,74,.31],[16,73,.5],[19,69,.44]],.81);
line(15,[[0,71,.25],[2,71,.26],[8,66,.58],[14,64,.3],[16,62,.53],[19,59,.49]],.69);
line(18,[[0,64,.32],[3,67,.37],[6,71,.31],[8,74,.43],[11,73,.31],[14,69,.3],[16,70,.46]],.75);
line(21,[[0,78,.65],[3,76,.34],[6,74,.34],[8,76,.6],[14,73,.27],[16,74,.39],[19,71,.52]]);
line(24,[[0,71,.49],[3,74,.32],[5,78,.36],[8,81,.68],[14,78,.32],[16,76,.71]],.93);
line(27,[[0,71,.53],[4,67,.34],[6,64,.32],[8,66,.31],[11,69,.39],[14,73,.22],[16,74,.48],[19,76,.41]],.84);
line(30,call,.91);
line(33,answer,.82);
line(36,[[0,71,.32],[3,74,.32],[5,78,.44],[8,76,.55],[11,74,.28],[14,69,.34],[16,73,.56]],.96);
line(39,[[0,74,.65],[3,69,.42],[5,76,.37],[8,78,.78],[10,74,.66]],1.1);
key(80.51,81,.083,.42,.61,.32,.24);
// A short radio chime threads the launch, alarm, recovery and end card together.
for(const t of [0,6,18,24,30,31,42,60,72,78]){
  const alert=t===30||t===31;
  const glaze = alert ? [83,78,71] : [78,81,86];
  for(let j=0;j<3;j++) {
    key(t+.035+.112*j,glaze[j],(alert?.051:.03)*(1+j*.08),-.46+j*.46,
        j===2?.27:.071,.35,.32);
  }
}

// Mark the film's chapter points with airy sweeps and low impacts.
for(let scene=0;scene<14;scene++){
  const t=scene*6, accent=[0,5,7,13].includes(scene);
  if(scene>0) wind(t-(accent?1.55:.81),accent?1.55:.81,accent?.17:.097,true);
  wind(t,accent?2.25:1.32,accent?.15:.084,false);
  if(accent||scene===1||scene===6||scene===9||scene===12) kick(t,accent?.77:.42,true);
  if(scene>0&&scene<13) key(t+.02,voicings[bars[scene*3]][3]+24,.041,.48,.44,.38,.28);
}
for(const at of [0,1,2,3,4,5,30,31,32,33,34,35,36,37,38,38.75,39.25,40,40.5,41]) {
  kick(at+.008,.50);
  kick(at+.205,.22);
}
for(let j=0;j<12;j++) hats(39+j*.21,.036+j*.006,noise()*.65,.029);

// Tape-like stereo feedback. The room uses a damped, orthogonal 8-line network.
const taps=[index(.375),index(.5)];
const lines=[1493,1619,1867,2027,2243,2593,2819,3163].map(n=>new Float32Array(n));
const ptr=new Int32Array(8), damp=new Float64Array(8), mix=new Float64Array(8);
let dl=0,dr=0,vl=0,vr=0;
const master=pair();
for(let i=0;i<frames;i++) {
  const a=i>=taps[0]?echo[1][i-taps[0]]:0;
  const b=i>=taps[1]?echo[0][i-taps[1]]:0;
  dl+=.27*(a-dl); dr+=.27*(b-dr);
  echo[0][i]+=dl*.36; echo[1][i]+=dr*.36;
  for(let m=0;m<8;m++){
    const y=lines[m][ptr[m]];
    damp[m]+=.51*(y-damp[m]);
    mix[m]=damp[m];
  }
  const rl=(mix[0]-mix[2]+mix[5]+mix[7])*.38;
  const rr=(mix[1]+mix[3]-mix[4]+mix[6])*.38;
  for(let step=1;step<8;step*=2) for(let start=0; start<8;start+=step*2) {
    for(let m=start;m<start+step;m++){
      const x=mix[m], y=mix[m+step];
      mix[m]=x+y; mix[m+step]=x-y;
    }
  }
  const inputL=(room[0][i]+dl*.47)*.42, inputR=(room[1][i]+dr*.47)*.42;
  for(let m=0;m<8;m++){
    const v=m%2 ? inputL : inputR;
    lines[m][ptr[m]]=mix[m]*.294+(m===1||m===4||m===6?-v:v);
    if(++ptr[m]>=lines[m].length) ptr[m]=0;
  }
  // A little breathing room for the kick and a gentle highpass on the mix bus.
  const factor=1-duck[i], fade=Math.min(1,i/620,(frames-i-1)/92000);
  const left=dry[0][i]+(bed[0][i]+rl+dl)*factor;
  const right=dry[1][i]+(bed[1][i]+rr+dr)*factor;
  vl+=.00224*(left-vl); vr+=.00224*(right-vr);
  master[0][i]=(left-vl)*fade;
  master[1][i]=(right-vr)*fade;
}

// Linked compression and soft saturation. Leave at least 1.5 dB for AAC peaks.
let envelope=0, peak=0, power=0;
const wav=Buffer.alloc(44+frames*4);
wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(2,22);
wav.writeUInt32LE(rate,24); wav.writeUInt32LE(rate*4,28); wav.writeUInt16LE(4,32);
wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(frames*4,40);
const db = v => +(20*Math.log10(v)).toFixed(2);
const sections = [];
for(let i=0;i<frames;i++){
  const a=master[0][i], b=master[1][i];
  const e=(a*a+b*b)*.5;
  envelope+=(e-envelope)*(e>envelope?.00132:.000148);
  const level=1.49/Math.pow(1+envelope*13,.34);
  for(let c=0;c<2;c++){
    const sample=.84*Math.tanh(master[c][i]*level);
    peak=Math.max(peak,Math.abs(sample)); power+=sample*sample;
    const k=Math.floor(i/(rate*6));
    sections[k]=(sections[k]??0)+sample*sample/(rate*12);
    wav.writeInt16LE(Math.round(sample*32767+noise()*.45),44+i*4+c*2);
  }
}
const folder=fileURLToPath(new URL('./build/',import.meta.url));
mkdirSync(folder,{recursive:true});
writeFileSync(folder+'score.wav',wav);
console.log({seconds:frames/rate,rate,peakDB:db(peak),rmsDB:db(Math.sqrt(power/(frames*2))),
  sectionRmsDB:sections.map(v=>db(Math.sqrt(v)))});
