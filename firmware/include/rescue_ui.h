#pragma once
#include <Arduino.h>

static const char RESCUE_UI_HTML[] PROGMEM = R"rawliteral(<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ESP32CAM-7F9D5C</title><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:14px/1.4 system-ui,sans-serif;background:#0b0f17;color:#e6edf7;padding:10px}
.w,.side,.sec{display:grid;gap:10px}.w{max-width:1100px;margin:0 auto}
.top,.c,.p,select,button,.pb{border:1px solid #243147}
.top,.c{background:#121926;border-radius:12px}
.p,select,button,.ts{background:#182235}
.p,.off,.sh small,.mt,.ft{color:#8fa0b8}
.top,.sh,.mt,.ft,.hud,.f{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.top,.sh,.mt,.ft,.hud{justify-content:space-between}.top{padding:10px 12px}
.d{width:9px;height:9px;border-radius:50%;background:#8fa0b8;flex:none}
.d.on{background:#10b981;box-shadow:0 0 8px #10b981}.d.e{background:#ef4444}
.p{border-radius:99px;padding:2px 8px;font-size:12px}.p b{color:#e6edf7}
.ap{border-color:#f59e0b;color:#f59e0b;display:none}
.cta,.bg{display:inline-flex;align-items:center;gap:5px;font-weight:600}
.cta{justify-content:center;text-decoration:none;color:#fff;font-size:13px;padding:9px 14px;border-radius:9px;background:linear-gradient(135deg,#3b82f6,#6366f1)}
.g{display:grid;grid-template-columns:1.6fr 1fr;gap:10px;align-items:start}
@media(max-width:820px){.g{grid-template-columns:1fr}.cta{width:100%}}
.c{overflow:hidden}.st{position:relative;background:#05070c;aspect-ratio:4/3;display:flex;align-items:center;justify-content:center}
.st img{width:100%;height:100%;object-fit:contain}
.hud{position:absolute;top:8px;left:8px;right:8px;pointer-events:none}
.bg{background:#0b0f17cc;border:1px solid #ffffff22;border-radius:7px;padding:3px 8px;font-size:12px}
.rb{background:#ef4444ea;border-color:#fca5a5;color:#fff;display:none}.rb.on{display:inline-flex;animation:pl 1.2s infinite}
@keyframes pl{50%{opacity:.5}}
.off{position:absolute;inset:0;background:#05070cdd;display:none;flex-direction:column;align-items:center;justify-content:center;gap:8px}.off.s{display:flex}
.bar{padding:10px;border-top:1px solid #243147}.bar select{flex:1;min-width:130px}
.sec{padding:11px 12px;gap:8px}.sh{font-size:13px;font-weight:700}.sh small,.mt,.ft{font-size:12px;font-weight:400}.ft{padding:9px 12px}
select,button{font:inherit;color:#e6edf7;border-radius:8px;padding:7px 10px;cursor:pointer}
.cta:hover,button:hover{filter:brightness(1.15)}button:disabled{opacity:.45;cursor:not-allowed}
.bp{background:#1d4ed8;border-color:#3b82f6;color:#fff}.bo{background:#065f46;border-color:#10b981;color:#fff}
.bw{background:#78350f;border-color:#f59e0b;color:#fff}.be{background:#7f1d1d;border-color:#ef4444;color:#fff}
.row>*{flex:1;min-width:68px}input[type=range]{flex:1;accent-color:#f59e0b;cursor:pointer}
.pb{height:6px;background:#0a0e16;border-radius:99px;overflow:hidden}
.pb i{display:block;height:100%;width:0;background:linear-gradient(90deg,#3b82f6,#10b981);transition:width .3s}
.ts{position:fixed;bottom:14px;right:14px;border:1px solid #3b82f6;padding:8px 12px;border-radius:9px;font-size:13px;opacity:0;pointer-events:none;transition:.2s;z-index:9}
.ts.s{opacity:1}.ts.e{border-color:#ef4444}
</style></head><body><div class="w">
<header class="top">
<div class="f"><i class="d" id="d"></i><b id="dv">ESP32CAM-7F9D5C</b>
<span class="p">IP <b id="ip">-</b></span><span class="p">FPS <b id="fp">-</b></span><span class="p">RSSI <b id="rs">-</b></span><span class="p ap" id="ap">AP</span></div>
<a id="st" class="cta" href="https://nikita56792.github.io/esp32-cam-studio/" target="_blank" rel="noopener">Открыть полную студию на GitHub Pages ↗</a>
</header>
<main class="g">
<section class="c">
<div class="st"><img id="im" alt="MJPEG"><div class="hud"><span class="bg"><i class="d on" style="width:7px;height:7px"></i><span id="rh">LIVE</span></span><span class="bg rb" id="rc">● REC <span id="rt">0s</span></span></div>
<div class="off" id="of"><span>Нет потока</span><button class="bp" id="br">Обновить</button></div></div>
<div class="bar f"><select id="rz"><option value="10">VGA 640×480</option><option value="11">SVGA 800×600</option><option value="13">HD 1280×720</option></select><button class="bp" id="bs">📷 Снимок</button><button id="bl">↻</button></div>
</section>
<aside class="side">
<section class="c sec"><div class="sh"><span>💡 Вспышка</span><small id="fv">0%</small></div><div class="f row"><input type="range" id="fl" min="0" max="255" value="0"><button id="bf" style="flex:0">0%</button></div></section>
<section class="c sec"><div class="sh"><span>💾 SD-карта</span><small id="ss">…</small></div><div class="pb"><i id="sb"></i></div><div class="mt"><span id="si">—</span><span id="ri"></span></div><div class="f row"><button class="bo" id="bp">Фото SD</button><button class="bp" id="bv">● Видео SD</button></div><button id="bm" style="display:none">Монтировать</button></section>
<section class="c sec"><div class="sh"><span>🔊 HW-508</span><small id="as">GPIO 13 • idle</small></div><div class="f row"><button class="bw" id="bb">Бип</button><button class="bp" id="bu">Сирена</button><button class="be" id="bx">Стоп</button></div></section>
<footer class="c ft"><span id="sy">—</span><button id="bq" style="padding:4px 9px;font-size:12px">Ребут</button></footer>
</aside></main></div><div class="ts" id="ts"></div>
<script>
(()=>{
const $=i=>document.getElementById(i),T=(i,v)=>($(i).textContent=v),C=(i,f)=>($(i).onclick=f),M=Math.round;
const SB=`http://${location.hostname}:81/stream`;
$('st').href=`https://nikita56792.github.io/esp32-cam-studio/?esp=${encodeURIComponent(location.origin)}`;
T('ip',location.hostname||'-');
let rec=0,dr=0,ft,tt,pt,rl=0;
const tip=(m,e)=>{const t=$('ts');t.textContent=m;t.className='ts s'+(e?' e':'');clearTimeout(tt);tt=setTimeout(()=>t.className='ts',2e3)};
const api=async(p,o)=>{const r=await fetch(p,o);if(!r.ok)throw new Error('HTTP '+r.status);return(r.headers.get('content-type')||'').includes('json')?r.json():r.text()};
const post=(p,b)=>api(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});
const run=(p,b,m,pl)=>post(p,b).then(()=>{tip(m);pl&&poll(1)}).catch(x=>tip(x.message,1));
const ls=b=>{$('of').classList.remove('s');$('im').src=b?SB+'?t='+Date.now():SB};
$('im').onerror=()=>$('of').classList.add('s');$('im').onload=()=>$('of').classList.remove('s');
C('br',()=>ls(1));C('bl',()=>ls(1));
$('rz').onchange=e=>run('/api/camera/config',{framesize:+e.target.value},'OK');
C('bs',async()=>{const b=$('bs');b.disabled=1;try{const r=await fetch('/api/snapshot?t='+Date.now());if(!r.ok)throw new Error(r.status);const u=URL.createObjectURL(await r.blob()),a=document.createElement('a');a.href=u;a.download=$('dv').textContent+'_'+Date.now()+'.jpg';a.click();setTimeout(()=>URL.revokeObjectURL(u),4e3);tip('Снимок ОК')}catch(x){tip(x.message,1)}finally{b.disabled=0}});
const fl=$('fl'),sf=v=>{T('fv',M(v/255*100)+'%');clearTimeout(ft);ft=setTimeout(()=>post('/api/camera/config',{flash_duty:+v}).catch(x=>tip(x.message,1)),80)};
fl.onpointerdown=()=>dr=1;fl.onpointerup=fl.onpointercancel=()=>dr=0;fl.oninput=e=>sf(e.target.value);fl.onchange=e=>{dr=0;sf(e.target.value)};
C('bf',()=>{fl.value=0;sf(0)});
C('bm',()=>run('/api/sd/mount',{},'SD OK',1));
C('bp',()=>run('/api/record/photo',{folder:'/photos',prefix:'rescue'},'Фото SD',1));
C('bv',()=>run(rec?'/api/record/video/stop':'/api/record/video/start',rec?{}:{fps:12,max_duration_s:300},rec?'Стоп':'Запись',1));
C('bb',()=>run('/api/audio/tone',{freq:2000,duration_ms:350,duty:128},'Бип'));
C('bu',()=>run('/api/audio/siren',{pattern:'sweep',duration_ms:3000,freq_min:800,freq_max:2400},'Сирена'));
C('bx',()=>run('/api/audio/stop',{},'Стоп'));
C('bq',()=>{if(confirm('Ребут ESP32-CAM?'))post('/api/system/reboot').then(()=>tip('Ребут…')).catch(()=>{})});
const up=ms=>{const s=(ms||0)/1e3|0,h=s/3600|0,m=s%3600/60|0;return h?h+'h '+m+'m':m+'m '+s%60+'s'};
async function loadR(){try{const d=await api('/api/camera/resolutions'),l=Array.isArray(d)?d:(d.resolutions||[]);if(l.length){$('rz').innerHTML=l.map(r=>`<option value="${r.framesize}">${r.name} ${r.width}×${r.height}</option>`).join('');rl=1}}catch(_){}}
async function poll(o){try{
const s=await api('/api/status'),w=s.wifi||{},c=s.camera||{},sd=s.sd||{},a=s.audio||{},y=s.system||{};
$('d').className='d on';if(s.device_id)T('dv',s.device_id);if(w.ip)T('ip',w.ip);
T('rs',w.rssi!=null?w.rssi+' dBm':'-');$('ap').style.display=w.rescue_ap?'inline':'none';
const f=c.actual_fps!=null?Number(c.actual_fps).toFixed(1):'-';
T('fp',f);T('rh',(c.resolution||(c.width?c.width+'×'+c.height:'LIVE'))+' • '+f+' FPS');
if(rl&&c.framesize!=null&&document.activeElement!==$('rz'))$('rz').value=String(c.framesize);
if(!dr&&c.flash_duty!=null){fl.value=c.flash_duty;T('fv',M(c.flash_duty/255*100)+'%')}
rec=!!sd.recording;T('ss',sd.mounted?(sd.card_type||'OK'):'Нет SD');
$('bm').style.display=sd.mounted?'none':'block';$('bp').disabled=$('bv').disabled=!sd.mounted;
$('sb').style.width=(sd.total_mb?Math.min(100,M((sd.used_mb||0)/sd.total_mb*100)):0)+'%';
T('si',sd.mounted?`${sd.used_mb||0}/${sd.total_mb||0} MB (${sd.free_mb||0} free)`:'Нет карты');
$('rc').classList.toggle('on',rec);T('rt',(sd.record_elapsed_s||0)+'s');T('ri',rec?`REC ${sd.record_frames||0}f`:'');
T('bv',rec?'■ Стоп':'● Видео SD');$('bv').className=rec?'be':'bp';
T('as',`GPIO ${a.pin??13}${a.differential?'+12':''} • ${a.mode||'idle'}`);
T('sy',`${w.ssid||'—'} • ${up(s.uptime_ms)}${y.free_psram!=null?' • '+M(y.free_psram/1024)+'KB':''}`);
}catch(_){$('d').className='d e'}finally{if(!o){clearTimeout(pt);pt=setTimeout(()=>poll(0),2e3)}}}
ls(0);loadR().then(()=>poll(0));
})();
</script></body></html>
)rawliteral";
