"""Offline narration, English captions, mix and final H.264 mux. Run from launch/."""
import sys, os, subprocess, wave, json
from pathlib import Path
import numpy as np
import scipy.signal as sig
from scipy.ndimage import gaussian_filter1d
import sherpa_onnx, soundfile as sf, imageio_ffmpeg
build = Path('build')
build.mkdir(exist_ok=True)
models=Path(os.getenv('KOKORO','../../field-assist/.local/model-assets/kokoro'))
rate=48000
# | is a caption break.
script=[
 (0.43,"Two alarms, fifteen seconds apart.|Where did the fault begin?"),
 (0.27,"Meet Signal. See your apps,|network and AI agents in one place."),
 (0.20,"Start with a slow checkout.|Follow the trace to the log that explains the delay."),
 (0.32,"See how devices connect,|with live polling, traps and system logs."),
 (0.25,"Discover approved devices.|Check their interfaces over a read-only SSH connection."),
 (0.18,"In this simulation, a router misses two polls.|Signal opens a major incident."),
 (0.18,"Fifteen seconds later, another router fails.|Their shared path points upstream."),
 (0.21,"Two good polls confirm recovery.|Replay both incidents, down to the second."),
 (0.22,"Ask the network copilot where latency is highest.|Check the evidence behind its answer."),
 (0.23,"See which agent reviewed the evidence,|how many tokens it used, and the estimated cost."),
 (0.13,"In Field Assist, inspect each model call,|from the input to the result and its confidence."),
 (0.18,"Upload examples, fine-tune the model,|then compare both versions on unseen data."),
 (0.10,"Monitor the data pipeline.|Test a ServiceNow handoff in a separate sandbox."),
 (0.52,"Signal.|From the first warning to confirmed recovery.")
]
def stamp(t):
    m,s=divmod(round(1000*t),60000)
    return f"00:{m:02d}:{s//1000:02d},{s%1000:03d}"
def speak():
    tts=sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
        kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(model=str(models/'model.onnx'),voices=str(models/'voices.bin'),
        tokens=str(models/'tokens.txt'),data_dir=str(models/'espeak-ng-data')),num_threads=3,provider='cpu')))
    voice=np.zeros(rate*84)
    captions=[]
    for n,(offset,phrase) in enumerate(script):
        read=phrase.replace('|',' ').replace('ServiceNow','Service Now').replace('AI agents','A.I. agents').replace('SSH','S.S.H.')
        if n==13: read='Signal.  From the first warning, to confirmed recovery.'
        speed=.97 if n in [0,13] else 1.01
        for i in range(3):
            wav=tts.generate(read,sid=7,speed=speed)
            a=np.asarray(wav.samples,dtype=np.float64)
            nz=np.flatnonzero(abs(a)>.002)
            a=a[max(0,nz[0]-1200):nz[-1]+2401]
            a=sig.resample_poly(a,rate,wav.sample_rate)
            seconds=len(a)/rate
            if seconds+offset<5.81:break
            speed*=min(1.25,seconds/(5.68-offset))
        assert seconds+offset<6,(phrase,seconds)
        a=sig.sosfilt(sig.butter(2,85,'highpass',fs=rate,output='sos'),a)
        a *= .145/(np.sqrt(np.mean(a*a))+1e-6)
        a = np.tanh(a*1.14)*.85
        start=n*6+offset
        j=round(rate*start)
        voice[j:j+len(a)]=a
        words=phrase.split('|')
        approx=int(len(a)*len(words[0])/len(phrase))
        gap=np.convolve((a[::48]**2),np.ones(70)/70,mode='same')
        p0=max(800,approx//48-460);p1=min(len(gap)-800,approx//48+460)
        delta=np.arange(p0,p1)-approx/48
        cut=start+(np.argmin(gap[p0:p1]+.0006*(delta/460)**2)+p0)/1000 if p1>p0 else start+approx/rate
        for top,bottom,text in zip([start,cut],[cut-.015,min(n*6+5.94,start+seconds+.22)],words):
            captions.append(f"{len(captions)+1}\n{stamp(top)} --> {stamp(bottom)}\n{text}\n")
        print(n,phrase, round(seconds,2), round(speed,3),flush=True)
    Path('Signal-English.srt').write_text('\n'.join(captions),encoding='utf-8')
    sf.write(build/'voice.wav',voice,rate,subtype='PCM_24')
def mix():
    v,sr=sf.read(build/'voice.wav'); music,ms=sf.read(build/'score.wav')
    assert sr==ms==rate and len(v)==len(music)==84*rate
    env=np.sqrt(np.mean(v.reshape(-1,480)**2,axis=1))
    gate=gaussian_filter1d(np.convolve((env>.016).astype(float),np.ones(42),mode='same').clip(0,1),12)
    duck=np.interp(np.arange(len(v))/480,np.arange(len(gate)),gate)
    music*=.093/np.sqrt((music**2).mean())
    band=sig.sosfilt(sig.butter(2,[450,4700],'bandpass',fs=rate,output='sos'),music,axis=0)
    m=(music-.21*band*duck[:,None])*(1.12-.55*duck[:,None])
    final=np.tanh((m+v[:,None])*1.1)*.93
    sf.write(build/'mix.wav',final,rate,subtype='PCM_24')
    print('Mix RMS and peak dB',20*np.log10([np.mean(final**2)**.5,np.max(np.abs(final))]))
def finish():
    ff=imageio_ffmpeg.get_ffmpeg_exe()
    (build/'chapters.txt').write_text(''.join(f"file 'part{n:02d}.mp4'\n" for n in range(14)))
    titles=['Signal', 'System overview', 'Metrics, traces and logs', 'Network topology', 'Device discovery and read-only SSH', 'Fault detection', 'Root cause analysis', 'Incident replay', 'Network copilot', 'Agent delegation and cost', 'Field Assist and Needle 3', 'Knowledge Base and fine-tuning', 'Kafka, Prometheus and ServiceNow', 'From warning to recovery']
    (build/'metadata.txt').write_text(';FFMETADATA1\n'+''.join(f'[CHAPTER]\nTIMEBASE=1/1000\nSTART={i*6000}\nEND={(i+1)*6000}\ntitle={name}\n' for i,name in enumerate(titles)))
    for output,track in [('Signal-Launch.mp4','mix'),('Signal-Music-Only.mp4','score')]:
        cmd=[ff,'-nostdin','-loglevel','error','-y','-f','concat','-safe','0','-i','build/chapters.txt','-i',f'build/{track}.wav']
        cmd+=['-i','build/metadata.txt']
        if track=='mix':cmd+=['-i','Signal-English.srt']
        cmd+=['-map','0:v:0','-map','1:a:0','-map_chapters','2']
        if track=='mix':cmd+=['-map','3:s:0','-c:s','mov_text','-metadata:s:s:0','language=eng','-disposition:s:0','0']
        cmd+=['-metadata','title=Signal | From warning to recovery','-c:v','copy','-c:a','aac','-b:a','256k','-movflags','+faststart',output]
        subprocess.run(cmd,check=True)
    subprocess.run([ff,'-v','error','-nostdin','-y','-ss','81.2','-i','Signal-Launch.mp4','-frames:v','1','-q:v','1','Signal-Poster.jpg'],check=True)
def share():
    ff=imageio_ffmpeg.get_ffmpeg_exe()
    subprocess.run([ff,'-nostdin','-loglevel','error','-y','-i','Signal-Launch.mp4','-i','build/mix.wav','-map','0:v:0','-map','1:a:0','-map','0:s:0',
        '-map_chapters','0','-vf','scale=1280:720:flags=lanczos','-vcodec','libx264','-preset','fast','-threads','5','-crf','22',
        '-maxrate','1250k','-bufsize','2300k','-pix_fmt','yuv420p','-c:a','aac','-b:a','144k','-c:s','copy',
        '-movflags','+faststart','Signal-Share.mp4'],check=True)
if __name__=='__main__':
    for opt in sys.argv[1:]:{'speak':speak,'mix':mix,'finish':finish,'share':share}[opt]()
