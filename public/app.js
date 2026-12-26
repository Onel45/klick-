(function(){
"use strict";
var $=function(s,r){return (r||document).querySelector(s)};
var $$=function(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))};
var vid=$('#vid'), tl=$('#tl');

var PRESETS={classic:{size:4.6,caps:false},outline:{size:5,caps:false},karaoke:{size:5.4,caps:true},pop:{size:6.6,caps:true},word:{size:7.4,caps:true}};
var S={dur:0,inT:0,outT:0,cues:[],name:'clip',url:null,file:null,peaks:null,nextId:1,serverId:null,tok:0,fetchId:null,xhr:null,
  style:{preset:'karaoke',size:5.4,pos:'bottom',color:'#ffffff',hl:'#ffe500',outline:'#000000',hookColor:'#e2402b',caps:true},
  fmt:{ratio:'9:16',mode:'blur',focus:0.5},
  extras:{hook:'',hookSec:3,silence:false,silenceLevel:'normal',enhance:false,aiHook:true,broll:false},
  tr:null,cutR:[],sugs:[],sugEngine:'',busy:false,cancel:false,results:[]};
var raf=0, liveId=null, liveW=-1, subKey='';

/* ---------- helpers ---------- */
function clamp(v,a,b){return Math.min(b,Math.max(a,v))}
function pad(n){return n<10?'0'+n:''+n}
function fmt(t){ if(!isFinite(t)) t=0; t=Math.max(0,t); var m=Math.floor(t/60), s=t-m*60; return m+':'+(s<10?'0':'')+s.toFixed(2); }
function fmtShort(t){ var m=Math.floor(t/60), s=Math.round(t-m*60); return m+':'+pad(s); }
function parseT(str){ str=String(str).trim().replace(',','.'); if(!str) return NaN; var p=str.split(':').map(Number); if(p.some(isNaN)) return NaN; var t=0; p.forEach(function(x){t=t*60+x}); return t; }
function stamp(t,sep){ var ms=Math.round(Math.max(0,t)*1000), h=Math.floor(ms/3600000), m=Math.floor(ms%3600000/60000), s=Math.floor(ms%60000/1000), r=ms%1000; return pad(h)+':'+pad(m)+':'+pad(s)+sep+String(r).padStart(3,'0'); }
function say(t,err){ var m=$('#msg'); m.textContent=t||''; m.className='msg'+(err?' err':''); }
function baseName(){ return (S.name||'clip').replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N} ._-]+/gu,'').trim()||'clip'; }
function sizeText(b){ return b>1048576? (b/1048576).toFixed(1)+' MB' : Math.max(1,Math.round(b/1024))+' KB'; }
function sleep(ms){ return new Promise(function(r){setTimeout(r,ms)}); }
function el(tag,cls,text){ var e=document.createElement(tag); if(cls) e.className=cls; if(text!==undefined) e.textContent=text; return e; }
function showView(v){
  $('#home').hidden=v!=='home'; $('#project').hidden=v!=='project'; $('#editView').hidden=v!=='editor';
  if(v!=='editor'&&!vid.paused) vid.pause();
  window.scrollTo(0,0);
  if(window.__klickView) window.__klickView(v);
}
function dl(name,text,type){ var u=URL.createObjectURL(new Blob([text],{type:type||'text/plain'})), a=document.createElement('a'); a.href=u; a.download=name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function(){URL.revokeObjectURL(u)},4000); }

/* ---------- toast (long tasks) ---------- */
var toastTimer=0;
function task(text,pct){
  clearTimeout(toastTimer);
  var t=$('#toast'); t.hidden=false; t.classList.remove('err'); $('#toastTxt').textContent=text;
  var b=$('#toastBar'); if(pct===undefined||pct===null){ b.hidden=true; } else { b.hidden=false; b.value=clamp(pct,0,1); }
}
function taskDone(text,ms){ task(text); $('#toastBar').hidden=true; toastTimer=setTimeout(function(){ $('#toast').hidden=true; },ms||3500); }
function taskErr(text){ clearTimeout(toastTimer); var t=$('#toast'); t.hidden=false; t.classList.add('err'); $('#toastTxt').textContent=text; $('#toastBar').hidden=true; toastTimer=setTimeout(function(){ t.hidden=true; },9000); }
$('#toastX').addEventListener('click',function(){ $('#toast').hidden=true; if(S.xhr){ try{S.xhr.abort()}catch(e){} } });

/* ---------- preferences ---------- */
function savePrefs(){ try{ localStorage.setItem('klick.prefs',JSON.stringify({style:S.style,fmt:S.fmt,extras:{silence:S.extras.silence,silenceLevel:S.extras.silenceLevel,enhance:S.extras.enhance,aiHook:S.extras.aiHook,broll:S.extras.broll}})); }catch(e){} }
function loadPrefs(){ try{ var p=JSON.parse(localStorage.getItem('klick.prefs')||'null'); if(!p) return; Object.assign(S.style,p.style||{}); Object.assign(S.fmt,p.fmt||{}); Object.assign(S.extras,p.extras||{}); }catch(e){} }
loadPrefs();

/* ---------- server calls ---------- */
function api(path,opt){
  return fetch(path,opt).then(async function(r){
    var j=null; try{ j=await r.json(); }catch(e){}
    if(!r.ok){ var er=new Error((j&&j.error)||'Request failed ('+r.status+')'); er.status=r.status; throw er; }
    return j;
  });
}
function postJSON(path,body){ return api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); }
function showLogin(){ showView('home'); $('#loginform').hidden=false; say('This Klick server needs an access code.'); $('#logincode').focus(); }
$('#loginform').addEventListener('submit',async function(e){
  e.preventDefault();
  try{ await postJSON('/api/login',{code:$('#logincode').value}); $('#loginform').hidden=true; $('#logincode').value=''; say('Unlocked. Paste a link or upload a video.'); loadCaps(); }
  catch(err){ say(err.message,true); }
});
var caps={stt:null,llm:false,tracking:false,broll:false};
function loadCaps(){ return api('/api/capabilities').then(function(c){ caps=c; renderAiHint(); if(window.__klickCaps) window.__klickCaps(c); applyFormat(); syncControls(); }).catch(function(){}); }
api('/api/config').then(function(c){ if(c&&c.locked&&!c.authed) showLogin(); else loadCaps(); }).catch(function(){ say('Cannot reach the Klick server. Start it with npm start and open the address it prints.',true); });

/* ---------- source loading ---------- */
function waitMeta(v,ms){
  return new Promise(function(res){
    var done=false;
    function fin(ok){ if(done) return; done=true; clearTimeout(tm); v.removeEventListener('loadedmetadata',onok); v.removeEventListener('error',onerr); res(ok); }
    function onok(){fin(true)} function onerr(){fin(false)}
    var tm=setTimeout(function(){fin(false)},ms);
    v.addEventListener('loadedmetadata',onok); v.addEventListener('error',onerr);
  });
}
async function fixDuration(){
  if(isFinite(vid.duration)&&vid.duration>0) return;
  await new Promise(function(res){
    var to=setTimeout(res,4000);
    vid.addEventListener('timeupdate',function h(){ vid.removeEventListener('timeupdate',h); clearTimeout(to); vid.currentTime=0; res(); });
    vid.currentTime=1e101;
  });
}
async function openSource(o){
  if(S.busy) return;
  var tok=++S.tok;
  say('Loading video…');
  if(o.serverId){
    try{
      await api('/api/playable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:o.serverId})});
      for(;;){
        var pj=await api('/api/playable/'+o.serverId);
        if(pj.state==='ready') break;
        if(pj.state==='error') throw new Error(pj.error);
        say('Converting the video so your browser can play it… '+Math.round(pj.pct*100)+'%'); task('Converting the video for the editor… '+Math.round(pj.pct*100)+'%',pj.pct);
        await sleep(900); if(tok!==S.tok) return;
      }
      $('#toast').hidden=true;
    }catch(err){ $('#toast').hidden=true; if(err.status===401) showLogin(); else say(err.message,true); return; }
  }
  vid.pause();
  if(S.url&&S.file){ try{URL.revokeObjectURL(S.url)}catch(e){} }
  vid.removeAttribute('crossorigin'); vid.src=o.url; vid.load();
  var ok=await waitMeta(vid,15000);
  if(tok!==S.tok) return;
  if(ok) await fixDuration();
  if(!ok||!isFinite(vid.duration)||vid.duration<=0||!vid.videoWidth){
    vid.removeAttribute('src'); vid.load();
    say(o.file?'This browser could not read that video. Try an MP4 or WebM file.':'The video was fetched but this browser cannot play it. Try another browser.',true);
    return;
  }
  S.serverId=o.serverId||null; S.url=o.url; S.file=o.file||null; S.name=o.name||'clip'; S.dur=vid.duration; S.inT=0; S.outT=S.dur; S.cues=[]; S.peaks=null; S.nextId=1;
  S.tr=null; S.cutR=[]; S.sugs=[]; liveId=null; liveW=-1; subKey='';
  $('#lname').textContent=S.name;
  $('#lmeta').textContent=vid.videoWidth+'×'+vid.videoHeight+' · '+fmt(S.dur)+(o.file?' · '+sizeText(o.file.size):' · from link');
  showView('editor'); $('#exportCard').hidden=!!S.projectEdit;
  $('#tcDur').textContent=fmt(S.dur);
  vid.currentTime=0;
  buildRuler(); applyFormat(); applyStyle(); syncControls(); renderAll(); renderTranscript(); renderSugs(); drawWave();
  say('Ready. Find the best clips, trim by hand, or add captions.');
  if(o.file) makeWave(o.file,tok);
  else if(o.serverId) fetch(o.url).then(function(r){return r.blob()}).then(function(b){return makeWave(b,tok)}).catch(function(){});
}
async function makeWave(file,tok){
  try{
    if(file.size>150*1048576) return;
    var buf=await file.arrayBuffer();
    var AC=window.AudioContext||window.webkitAudioContext; if(!AC) return;
    var ac=new AC(); var ab=await ac.decodeAudioData(buf); try{ac.close()}catch(e){}
    if(tok!==S.tok) return;
    var ch=ab.getChannelData(0), n=1400, step=Math.max(1,Math.floor(ch.length/n)), peaks=new Float32Array(n), mx=0;
    for(var i=0;i<n;i++){ var m=0,s=i*step,inc=Math.max(1,step>>6); for(var j=0;j<step;j+=inc){ var v=Math.abs(ch[s+j]||0); if(v>m) m=v; } peaks[i]=m; if(m>mx) mx=m; }
    if(mx>0) for(var k=0;k<n;k++) peaks[k]/=mx;
    S.peaks=peaks; drawWave();
  }catch(e){}
}

/* ---------- timeline ---------- */
function pct(t){return (S.dur? t/S.dur*100:0)}
function buildRuler(){
  var r=$('#ruler'); r.textContent=''; var w=tl.clientWidth||600;
  var steps=[0.5,1,2,5,10,15,30,60,120,300,600,900,1800,3600], step=3600;
  for(var i=0;i<steps.length;i++){ if(steps[i]/S.dur*w>=64){ step=steps[i]; break; } }
  for(var t=0;t<=S.dur+1e-6;t+=step){ var d=document.createElement('span'); d.style.left=pct(t)+'%'; d.textContent=fmtShort(t); r.appendChild(d); }
}
function drawWave(){
  var c=$('#wave'), dpr=window.devicePixelRatio||1, w=tl.clientWidth||600, h=76;
  c.width=Math.round(w*dpr); c.height=Math.round(h*dpr);
  var x=c.getContext('2d'); x.setTransform(dpr,0,0,dpr,0,0); x.clearRect(0,0,w,h);
  x.fillStyle=getComputedStyle(document.documentElement).getPropertyValue('--wave').trim()||'#7b8796';
  if(!S.peaks){ x.fillRect(0,h/2-1,w,2); return; }
  var n=S.peaks.length, bw=Math.max(1,w/n);
  for(var i=0;i<n;i++){ var amp=Math.max(1,S.peaks[i]*(h-12)); x.fillRect(i*bw,(h-amp)/2,Math.max(1,bw-0.5),amp); }
}
function updateRange(){
  $('#dimL').style.width=pct(S.inT)+'%';
  $('#dimR').style.width=(100-pct(S.outT))+'%';
  var rg=$('#range'); rg.style.left=pct(S.inT)+'%'; rg.style.width=(pct(S.outT)-pct(S.inT))+'%';
  $('#hIn').style.left=pct(S.inT)+'%'; $('#hOut').style.left=pct(S.outT)+'%';
  $('#hIn').setAttribute('aria-valuenow',S.inT.toFixed(2)); $('#hOut').setAttribute('aria-valuenow',S.outT.toFixed(2));
  $('#inT').value=fmt(S.inT); $('#outT').value=fmt(S.outT); $('#clipLen').textContent=fmt(S.outT-S.inT);
  renderTrack(); scheduleOut(); scheduleTrack();
}
function renderTrack(){
  var tr=$('#track'); tr.textContent='';
  S.cues.forEach(function(c){
    var b=document.createElement('div'); b.className='cb'+(c.id===liveId?' live':''); b.dataset.id=c.id;
    b.style.left=pct(c.start)+'%'; b.style.width=Math.max(0.4,pct(c.end)-pct(c.start))+'%'; b.textContent=c.text; tr.appendChild(b);
  });
}
function renderCuts(){
  var l=$('#cutlayer'); l.textContent='';
  S.cutR.forEach(function(r){ var i=document.createElement('i'); i.style.left=pct(r[0])+'%'; i.style.width=Math.max(0.15,pct(r[1])-pct(r[0]))+'%'; l.appendChild(i); });
}
function updateHead(t){ $('#head').style.left=pct(t)+'%'; $('#tcNow').textContent=fmt(t); }
function seek(t){ t=clamp(t,0,S.dur); vid.currentTime=t; updateHead(t); updateSub(t); followWord(t); drawBg(); }
function setIn(t){ S.inT=clamp(t,0,S.outT-0.2); updateRange(); renderList(); }
function setOut(t){ S.outT=clamp(t,S.inT+0.2,S.dur); updateRange(); renderList(); }
function setRange(a,b){ S.inT=clamp(a,0,S.dur-0.2); S.outT=clamp(b,S.inT+0.2,S.dur); updateRange(); renderList(); }

var drag=null;
function tlMove(e){
  var r=tl.getBoundingClientRect(), t=clamp((e.clientX-r.left)/r.width,0,1)*S.dur;
  if(drag==='in'){ setIn(t); seek(S.inT); }
  else if(drag==='out'){ setOut(t); seek(Math.max(S.inT,S.outT-0.05)); }
  else seek(t);
}
tl.addEventListener('pointerdown',function(e){
  var h=e.target.closest('.handle'); drag=h?(h.id==='hIn'?'in':'out'):'seek';
  try{tl.setPointerCapture(e.pointerId)}catch(x){}
  if(!vid.paused) vid.pause();
  tlMove(e); e.preventDefault();
});
tl.addEventListener('pointermove',function(e){ if(drag) tlMove(e); });
['pointerup','pointercancel'].forEach(function(n){ tl.addEventListener(n,function(){ drag=null; }); });
[['#hIn','in'],['#hOut','out']].forEach(function(p){
  $(p[0]).addEventListener('keydown',function(e){
    var d=e.key==='ArrowLeft'?-1:e.key==='ArrowRight'?1:0; if(!d) return;
    d*=e.shiftKey?1:0.1; if(p[1]==='in') setIn(S.inT+d); else setOut(S.outT+d); e.preventDefault();
  });
});
var rt=0; window.addEventListener('resize',function(){ clearTimeout(rt); rt=setTimeout(function(){ if(S.dur){ buildRuler(); drawWave(); } },120); });
try{ window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(){ setTimeout(drawWave,50); }); }catch(e){}

/* ---------- playback ---------- */
function cutAt(t){ for(var i=0;i<S.cutR.length;i++){ var r=S.cutR[i]; if(t>=r[0]&&t<r[1]-0.02) return r[1]; } return null; }
function tick(){
  var t=vid.currentTime; updateHead(t); updateSub(t); followWord(t); drawBg(); posTrack(t);
  if(!vid.paused){
    var skip=cutAt(t); if(skip!==null&&skip<S.outT){ vid.currentTime=skip+0.01; }
    if(t>=S.outT-0.01){ vid.pause(); vid.currentTime=S.inT; updateHead(S.inT); updateSub(S.inT); return; }
    raf=requestAnimationFrame(tick);
  }
}
vid.addEventListener('play',function(){ $('#play').textContent='Pause'; cancelAnimationFrame(raf); raf=requestAnimationFrame(tick); });
vid.addEventListener('pause',function(){ $('#play').textContent='Play clip'; cancelAnimationFrame(raf); tick(); });
vid.addEventListener('seeked',function(){ if(vid.paused) tick(); });
vid.addEventListener('loadeddata',function(){ drawBg(); });
function togglePlay(){
  if(!S.dur) return;
  if(vid.paused){ var t=vid.currentTime; if(t<S.inT-0.05||t>=S.outT-0.05) vid.currentTime=S.inT; var p=vid.play(); if(p&&p.catch) p.catch(function(){ say('The browser blocked playback. Press Play again.',true); }); }
  else vid.pause();
}
$('#play').addEventListener('click',togglePlay);

/* ---------- format preview (crop / blur / bars) ---------- */
var bgc=$('#bgc'), bgx=bgc.getContext('2d');
function ratioVal(){ var r=S.fmt.ratio; return r==='9:16'?9/16:r==='1:1'?1:r==='4:5'?4/5:((vid.videoWidth/vid.videoHeight)||16/9); }
function reframed(){ return S.fmt.ratio!=='original'; }
function applyFormat(){
  var p=$('#player'), ar=ratioVal();
  p.style.setProperty('--ar',ar.toFixed(5)); p.style.setProperty('--arn',ar.toFixed(5));
  var f=Math.round(S.fmt.focus*100);
  var fol=reframed()&&S.fmt.mode==='follow';
  vid.style.objectFit=(reframed()&&(S.fmt.mode==='crop'||fol))?'cover':'contain';
  vid.style.objectPosition=f+'% '+f+'%';
  if(fol&&S.track) posTrack(vid.currentTime||0);
  var blur=reframed()&&S.fmt.mode==='blur';
  bgc.hidden=!blur; bgc.width=40; bgc.height=Math.max(8,Math.round(40/ar));
  $('#fitRow').hidden=!reframed(); $('#focusFld').hidden=!(reframed()&&S.fmt.mode==='crop');
  $$('#fitMode option').forEach(function(o){ if(o.value==='follow') o.disabled=!caps.tracking; });
  $$('#ratioSeg button').forEach(function(b){ b.setAttribute('aria-checked',b.dataset.ratio===S.fmt.ratio); });
  $('#fitMode').value=S.fmt.mode; $('#focus').value=f;
  var names={original:'Original shape','9:16':'Vertical 9:16','1:1':'Square 1:1','4:5':'Portrait 4:5'};
  $('#fmtName').textContent=names[S.fmt.ratio];
  var hint={follow:followHint(),crop:'The picture fills the frame. Drag the video, or use Focus, to choose what stays in view.',blur:'The whole picture sits in the middle over a blurred copy of itself.',fit:'The whole picture sits in the middle with black bars.'};
  $('#fmtHint').textContent=reframed()?hint[S.fmt.mode]:'9:16 suits Shorts, Reels and TikTok. 1:1 and 4:5 suit feed posts.';
  drawBg(); subKey=''; updateSub(vid.currentTime||0); savePrefs(); scheduleTrack();
}
/* face / speaker tracking preview: the server finds the track, the player pans along it */
var trackTimer=0, trackTok=0, trackNote='';
function followHint(){
  if(!caps.tracking) return 'Face tracking needs Python with OpenCV on the server (pip install opencv-python-headless).';
  if(trackNote) return trackNote;
  return 'The crop follows the person who is talking. Klick looks for faces when you stop moving the clip handles.';
}
function scheduleTrack(){
  clearTimeout(trackTimer);
  if(!(reframed()&&S.fmt.mode==='follow'&&S.dur&&caps.tracking)){ S.track=null; return; }
  trackTimer=setTimeout(fetchTrack,900);
}
async function fetchTrack(){
  var tok=++trackTok, a=S.inT, b=S.outT;
  if(S.busy||b-a<0.3) return;
  try{
    if(!S.serverId){ S.busy=true; try{ await ensureUploaded(); } finally{ S.busy=false; $('#toast').hidden=true; } }
    trackNote='Looking for faces…'; $('#fmtHint').textContent=trackNote;
    var r=await postJSON('/api/track',{id:S.serverId,start:a,end:b,ratio:S.fmt.ratio});
    if(tok!==trackTok) return;
    S.track={a:a,keys:r.keys};
    trackNote=!r.keys.length||r.coverage<0.15?'No face was found in this clip, so the crop stays centred.':r.speakers>1?'Following the active speaker. '+r.speakers+' people were found.':'Following the face.';
    $('#fmtHint').textContent=followHint(); posTrack(vid.currentTime||0);
  }catch(e){ if(tok!==trackTok) return; S.track=null; trackNote='Could not track faces: '+e.message; $('#fmtHint').textContent=trackNote; }
}
function posTrack(t){
  var k=S.track&&S.track.keys; if(!k||!k.length||!(reframed()&&S.fmt.mode==='follow')) return;
  var rel=clamp(t-S.track.a,0,1e9), i=0; while(i<k.length-1&&k[i+1][0]<=rel) i++;
  var p=k[i], q=k[Math.min(i+1,k.length-1)], f=q[0]>p[0]?clamp((rel-p[0])/(q[0]-p[0]),0,1):0;
  vid.style.objectPosition=((p[1]+(q[1]-p[1])*f)*100).toFixed(1)+'% '+((p[2]+(q[2]-p[2])*f)*100).toFixed(1)+'%';
}
function drawBg(){
  if(bgc.hidden||!vid.videoWidth) return;
  var cw=bgc.width, ch=bgc.height, sc=Math.max(cw/vid.videoWidth,ch/vid.videoHeight), w=vid.videoWidth*sc, h=vid.videoHeight*sc;
  try{ bgx.drawImage(vid,(cw-w)/2,(ch-h)/2,w,h); }catch(e){}
}
function setFocus(v){ S.fmt.focus=clamp(v,0,1); var f=Math.round(S.fmt.focus*100); vid.style.objectPosition=f+'% '+f+'%'; $('#focus').value=f; savePrefs(); }
$$('#ratioSeg button').forEach(function(b){ b.addEventListener('click',function(){ S.fmt.ratio=b.dataset.ratio; applyFormat(); }); });
$('#fitMode').addEventListener('change',function(e){ S.fmt.mode=e.target.value; S.fmt.userMode=true; applyFormat(); });
$('#focus').addEventListener('input',function(e){ setFocus(+e.target.value/100); });
var pd=null, player=$('#player');
player.addEventListener('pointerdown',function(e){ if(e.button!==0) return; pd={x:e.clientX,f:S.fmt.focus,moved:false,id:e.pointerId}; });
player.addEventListener('pointermove',function(e){
  if(!pd) return; var dx=e.clientX-pd.x, rect=player.getBoundingClientRect();
  var ov=Math.max(0,rect.height*vid.videoWidth/vid.videoHeight-rect.width);
  var canPan=reframed()&&S.fmt.mode==='crop'&&ov>1;
  if(!pd.moved&&canPan&&Math.abs(dx)>5){ pd.moved=true; try{player.setPointerCapture(pd.id)}catch(x){} }
  if(pd.moved) setFocus(pd.f-dx/ov);
});
['pointerup','pointercancel'].forEach(function(n){ player.addEventListener(n,function(e){ if(pd&&!pd.moved&&n==='pointerup') togglePlay(); pd=null; }); });

/* ---------- captions ---------- */
function activeCue(t){ var f=null; S.cues.forEach(function(c){ if(c.text.trim()&&t>=c.start&&t<c.end) f=c; }); return f; }
function wordsOf(c){
  if(c.words&&c.words.length) return c.words;
  var toks=c.text.split(/\s+/).filter(Boolean); if(!toks.length) return [];
  var per=(c.end-c.start)/toks.length;
  return toks.map(function(w,i){ return {w:w,s:c.start+i*per,e:c.start+(i+1)*per}; });
}
function chunkWords(ws,max,gap){
  var out=[],cur=[];
  ws.forEach(function(w,i){ if(cur.length&&(cur.length>=max||w.s-ws[i-1].e>gap)){ out.push(cur); cur=[]; } cur.push(w); });
  if(cur.length) out.push(cur); return out;
}
function updateSub(t){
  var box=$('#sub'), st=S.style, c=activeCue(t), hp=$('#hookp');
  // hook title preview
  var rel=t-S.inT, hk=S.extras.hook.trim();
  hp.hidden=!(hk&&rel>=0.1&&rel<S.extras.hookSec); if(!hp.hidden&&hp.textContent!==hk) hp.textContent=hk;
  var id=c?c.id:null;
  if(id!==liveId){
    liveId=id;
    $$('#cueList .cue').forEach(function(li){ li.classList.toggle('live',+li.dataset.id===id); });
    $$('#track .cb').forEach(function(b){ b.classList.toggle('live',+b.dataset.id===id); });
  }
  if(!c){ box.hidden=true; return; }
  var inner=$('#subt');
  if(st.preset==='karaoke'||st.preset==='pop'||st.preset==='word'){
    var ws=wordsOf(c); if(!ws.length){ box.hidden=true; return; }
    var idx=0; for(var i=0;i<ws.length;i++){ if(t>=ws[i].s) idx=i; }
    var list=ws, base=0;
    if(st.preset==='pop'||st.preset==='word'){
      var chs=chunkWords(ws,st.preset==='word'?1:3,0.5), acc=0, ci=0;
      for(var k=0;k<chs.length;k++){ if(idx<acc+chs[k].length){ ci=k; break; } acc+=chs[k].length; }
      list=chs[ci]; base=acc;
      if(t<list[0].s||t>=list[list.length-1].e){ box.hidden=true; return; }
    }
    box.hidden=false;
    var key=c.id+'|'+st.preset+'|'+base+'|'+idx;
    if(key!==subKey){
      subKey=key; inner.textContent='';
      list.forEach(function(w,j){ var s=el('span','w'+((base+j)===idx?' on':''),w.w+(j<list.length-1?' ':'')); inner.appendChild(s); });
    }
  } else {
    box.hidden=false; var k2=c.id+'|'+st.preset+'|'+c.text;
    if(k2!==subKey){ subKey=k2; inner.textContent=c.text; }
  }
}
function applyStyle(){
  var st=S.style, p=$('#player'), s=$('#sub');
  p.style.setProperty('--sz',st.size); p.style.setProperty('--sc',st.color); p.style.setProperty('--hl',st.hl); p.style.setProperty('--oc',st.outline||'#000000'); p.style.setProperty('--hookbg',st.hookColor||'#e2402b');
  s.className='sub pos-'+st.pos+' p-'+st.preset+(st.caps?' caps':'');
  $('#hlFld').hidden=!(st.preset==='karaoke'||st.preset==='pop'||st.preset==='word');
  subKey=''; updateSub(vid.currentTime||0);
}
function syncControls(){
  var st=S.style;
  $$('#presetSeg button').forEach(function(b){ b.setAttribute('aria-checked',b.dataset.preset===st.preset); });
  $('#stOut').value=st.outline||'#000000'; $('#stHook').value=st.hookColor||'#e2402b'; $('#stSize').value=st.size; $('#stPos').value=st.pos; $('#stCol').value=st.color; $('#stHl').value=st.hl; $('#stCaps').checked=!!st.caps;
  $('#hookText').value=S.extras.hook; $('#aiHook').checked=!!S.extras.aiHook; $('#exSil').checked=!!S.extras.silence; $('#silLvl').value=S.extras.silenceLevel; $('#silRow').hidden=!S.extras.silence; $('#exEnh').checked=!!S.extras.enhance; $('#exBroll').checked=!!S.extras.broll; $('#exBroll').disabled=!caps.broll;
}
$$('#presetSeg button').forEach(function(b){ b.addEventListener('click',function(){
  var p=b.dataset.preset; S.style.preset=p; S.style.size=PRESETS[p].size; S.style.caps=PRESETS[p].caps; syncControls(); applyStyle(); savePrefs();
}); });
$('#stSize').addEventListener('input',function(e){ S.style.size=+e.target.value; applyStyle(); savePrefs(); });
$('#stPos').addEventListener('change',function(e){ S.style.pos=e.target.value; applyStyle(); savePrefs(); });
$('#stCol').addEventListener('input',function(e){ S.style.color=e.target.value; applyStyle(); savePrefs(); });
$('#stHl').addEventListener('input',function(e){ S.style.hl=e.target.value; applyStyle(); savePrefs(); });
$('#stOut').addEventListener('input',function(e){ S.style.outline=e.target.value; applyStyle(); savePrefs(); });
$('#stHook').addEventListener('input',function(e){ S.style.hookColor=e.target.value; applyStyle(); savePrefs(); });
$('#stCaps').addEventListener('change',function(e){ S.style.caps=e.target.checked; applyStyle(); savePrefs(); });
$('#hookText').addEventListener('input',function(e){ S.extras.hook=e.target.value; updateSub(vid.currentTime||0); });
$('#aiHook').addEventListener('change',function(e){ S.extras.aiHook=e.target.checked; savePrefs(); });
$('#exSil').addEventListener('change',function(e){ S.extras.silence=e.target.checked; $('#silRow').hidden=!e.target.checked; savePrefs(); });
$('#silLvl').addEventListener('change',function(e){ S.extras.silenceLevel=e.target.value; savePrefs(); });
$('#exEnh').addEventListener('change',function(e){ S.extras.enhance=e.target.checked; savePrefs(); });
$('#exBroll').addEventListener('change',function(e){ S.extras.broll=e.target.checked; savePrefs(); });

/** after a text edit keep the spoken timing: same number of words keeps each word's time, otherwise words are spread evenly */
function retime(c){
  var toks=c.text.split(/\s+/).filter(Boolean); if(!toks.length) return null;
  if(c.words&&c.words.length===toks.length) return c.words.map(function(w,i){ return {w:toks[i],s:w.s,e:w.e}; });
  var per=(c.end-c.start)/toks.length;
  return toks.map(function(w,i){ return {w:w,s:c.start+i*per,e:c.start+(i+1)*per}; });
}
function sortCues(){ S.cues.sort(function(a,b){return a.start-b.start||a.id-b.id}); }
function addCue(start,end,text,words){ var c={id:S.nextId++,start:start,end:end,text:text||''}; if(words) c.words=words; S.cues.push(c); return c; }
function newCueHere(){
  if(!S.dur) return;
  var s=clamp(vid.currentTime,0,Math.max(0,S.dur-0.3)), c=addCue(s,Math.min(S.dur,s+2),'');
  sortCues(); renderList(); renderTrack(); switchTab('cap');
  var ta=document.getElementById('c'+c.id+'-t'); if(ta){ ta.scrollIntoView({block:'nearest'}); ta.focus(); }
}
function svg(d){ return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+d+'</svg>'; }
function rowEl(c){
  var li=document.createElement('li'); li.className='cue'; li.dataset.id=c.id;
  li.innerHTML='<div class="cue-head">'
   +'<div class="tf"><input class="tin" data-k="start" id="c'+c.id+'-s" inputmode="decimal" spellcheck="false" aria-label="Subtitle start"><button class="mini" data-act="nowS" type="button" aria-label="Set start to playhead">Now</button></div>'
   +'<span class="arrow" aria-hidden="true">→</span>'
   +'<div class="tf"><input class="tin" data-k="end" id="c'+c.id+'-e" inputmode="decimal" spellcheck="false" aria-label="Subtitle end"><button class="mini" data-act="nowE" type="button" aria-label="Set end to playhead">Now</button></div>'
   +'<div class="cue-actions"><button class="icon" data-act="go" type="button" aria-label="Jump to this subtitle">'+svg('<path d="M4 3l9 5-9 5z"/>')+'</button><button class="icon" data-act="del" type="button" aria-label="Delete this subtitle">'+svg('<path d="M3 4h10M6.5 4V2.5h3V4M4.5 4l.6 9h5.8l.6-9"/>')+'</button></div>'
   +'</div><textarea id="c'+c.id+'-t" rows="2" aria-label="Subtitle text" placeholder="Type the line"></textarea>';
  li.querySelector('[data-k=start]').value=fmt(c.start);
  li.querySelector('[data-k=end]').value=fmt(c.end);
  li.querySelector('textarea').value=c.text;
  li.classList.toggle('dimmed',c.end<=S.inT||c.start>=S.outT);
  if(c.id===liveId) li.classList.add('live');
  return li;
}
function renderList(){
  var ul=$('#cueList'), top=ul.scrollTop; ul.textContent='';
  if(!S.cues.length){ var e=el('li','empty','No subtitles yet. Press Auto captions, or play to where someone starts speaking and press Add subtitle.'); ul.appendChild(e); }
  else S.cues.forEach(function(c){ ul.appendChild(rowEl(c)); });
  ul.scrollTop=top;
  var n=S.cues.length; $('#subCount').textContent=n? n+(n===1?' line':' lines') : 'No lines yet';
}
function renderAll(){ updateRange(); renderList(); updateHead(vid.currentTime||0); updateSub(vid.currentTime||0); renderCuts(); }
function cueById(li){ var id=+li.dataset.id; return S.cues.find(function(c){return c.id===id}); }
$('#cueList').addEventListener('input',function(e){
  if(e.target.tagName!=='TEXTAREA') return;
  var c=cueById(e.target.closest('.cue')); if(!c) return;
  c.text=e.target.value; c.words=retime(c); subKey=''; renderTrack(); updateSub(vid.currentTime);
});
$('#cueList').addEventListener('change',function(e){
  var inp=e.target; if(!inp.classList.contains('tin')) return;
  var c=cueById(inp.closest('.cue')); if(!c) return;
  var v=parseT(inp.value);
  if(isNaN(v)){ inp.value=fmt(c[inp.dataset.k]); return; }
  v=clamp(v,0,S.dur);
  if(inp.dataset.k==='start'){ c.start=v; if(c.end<=v) c.end=Math.min(S.dur,v+0.5); }
  else { c.end=v; if(c.end<=c.start) c.end=Math.min(S.dur,c.start+0.3); }
  c.words=null; sortCues(); renderList(); renderTrack(); subKey=''; updateSub(vid.currentTime);
});
$('#cueList').addEventListener('click',function(e){
  var b=e.target.closest('[data-act]'); if(!b) return;
  var c=cueById(b.closest('.cue')); if(!c) return;
  var act=b.dataset.act, now=vid.currentTime;
  if(act==='del'){ S.cues=S.cues.filter(function(x){return x!==c}); liveId=null; }
  else if(act==='go'){ vid.pause(); seek(c.start); return; }
  else if(act==='nowS'){ c.start=clamp(now,0,S.dur); if(c.end<=c.start) c.end=Math.min(S.dur,c.start+2); c.words=null; sortCues(); }
  else if(act==='nowE'){ c.end=clamp(Math.max(now,c.start+0.1),0,S.dur); c.words=null; }
  subKey=''; renderList(); renderTrack(); updateSub(vid.currentTime);
});
$('#addCue').addEventListener('click',newCueHere);
$('#addNow').addEventListener('click',newCueHere);

function clipCuesRel(){
  return S.cues.filter(function(c){return c.text.trim()&&c.end>S.inT&&c.start<S.outT})
    .map(function(c){return {s:Math.max(c.start,S.inT)-S.inT,e:Math.min(c.end,S.outT)-S.inT,t:c.text.trim()}})
    .sort(function(a,b){return a.s-b.s});
}
function toSRT(){ return clipCuesRel().map(function(c,i){return (i+1)+'\n'+stamp(c.s,',')+' --> '+stamp(c.e,',')+'\n'+c.t+'\n'}).join('\n'); }
function toVTT(){ return 'WEBVTT\n\n'+clipCuesRel().map(function(c){return stamp(c.s,'.')+' --> '+stamp(c.e,'.')+'\n'+c.t+'\n'}).join('\n'); }
async function copyText(text,label){
  if(!clipCuesRel().length){ say('Add at least one subtitle inside the clip first.',true); return; }
  try{ await navigator.clipboard.writeText(text); $('#fb').hidden=true; say(label+' copied. Times start at the clip start.'); }
  catch(e){ var fb=$('#fb'); fb.hidden=false; fb.value=text; fb.focus(); fb.select(); say('Copying is blocked here. The text is selected below, so copy it from there.'); }
}
$('#copySrt').addEventListener('click',function(){copyText(toSRT(),'SRT')});
$('#copyVtt').addEventListener('click',function(){copyText(toVTT(),'VTT')});
$('#saveSrt').addEventListener('click',function(){
  if(!clipCuesRel().length){ say('Add at least one subtitle inside the clip first.',true); return; }
  dl(baseName()+'.srt',toSRT()); say('Saved. Times start at the clip start.');
});
function parseSubs(txt){
  var out=[], re=/((?:\d+:)?\d+:\d+[.,]\d+)\s*-->\s*((?:\d+:)?\d+:\d+[.,]\d+)/;
  txt.replace(/\r/g,'').replace(/^\uFEFF/,'').split(/\n{2,}/).forEach(function(b){
    var lines=b.split('\n'), i=lines.findIndex(function(l){return re.test(l)}); if(i<0) return;
    var m=lines[i].match(re), text=lines.slice(i+1).join('\n').replace(/<[^>]+>/g,'').trim();
    out.push({start:parseT(m[1]),end:parseT(m[2]),text:text});
  });
  return out;
}
$('#subfile').addEventListener('change',async function(e){
  var f=e.target.files&&e.target.files[0]; e.target.value=''; if(!f) return;
  try{
    var list=parseSubs(await f.text()).filter(function(c){return isFinite(c.start)&&isFinite(c.end)&&c.end>c.start&&c.start<S.dur});
    list.forEach(function(c){ addCue(clamp(c.start,0,S.dur),clamp(c.end,0,S.dur),c.text); });
    sortCues(); renderList(); renderTrack(); updateSub(vid.currentTime);
    say(list.length? 'Imported '+list.length+(list.length===1?' subtitle.':' subtitles.')+' Times are read against the full video.' : 'No subtitles found in that file.', !list.length);
  }catch(x){ say('That file could not be read.',true); }
});

/* ---------- in / out fields, keys ---------- */
$('#setIn').addEventListener('click',function(){ setIn(vid.currentTime); });
$('#setOut').addEventListener('click',function(){ setOut(vid.currentTime); });
$('#inT').addEventListener('change',function(e){ var v=parseT(e.target.value); if(isNaN(v)) updateRange(); else { setIn(v); seek(S.inT); } });
$('#outT').addEventListener('change',function(e){ var v=parseT(e.target.value); if(isNaN(v)) updateRange(); else setOut(v); });
document.addEventListener('keydown',function(e){
  if(!S.dur||e.metaKey||e.ctrlKey||e.altKey) return;
  var tg=e.target&&e.target.tagName; if(tg==='INPUT'||tg==='TEXTAREA'||tg==='SELECT'||tg==='BUTTON') return;
  if($('#editView').hidden) return;
  if(e.key===' '){ e.preventDefault(); togglePlay(); }
  else if(e.key==='i'||e.key==='I'){ setIn(vid.currentTime); }
  else if(e.key==='o'||e.key==='O'){ setOut(vid.currentTime); }
  else if(e.key==='c'||e.key==='C'){ e.preventDefault(); newCueHere(); }
});

/* ---------- tabs ---------- */
function switchTab(which){
  ['cap','tr','ai'].forEach(function(k){ $('#tab-'+k).setAttribute('aria-selected',k===which); $('#pn-'+k).hidden=(k!==which); });
  if(which==='tr') scrollToLive(true);
}
['cap','tr','ai'].forEach(function(k){ $('#tab-'+k).addEventListener('click',function(){ switchTab(k); }); });
function sourceTab(which){
  var up=which==='up';
  $('#tab-up').setAttribute('aria-selected',up); $('#tab-ln').setAttribute('aria-selected',!up);
  $('#p-up').hidden=!up; $('#p-ln').hidden=up; say('');
}
$('#tab-up').addEventListener('click',function(){sourceTab('up')});
$('#tab-ln').addEventListener('click',function(){sourceTab('ln')});
$('#change').addEventListener('click',function(){ vid.pause(); if(S.projectEdit&&window.__klickBack) window.__klickBack(); else { showView('home'); say(''); } });

/* ---------- link and upload ---------- */
function takeFile(f){
  if(!f) return;
  if(f.type&&f.type.indexOf('video/')!==0&&!/\.(mp4|webm|mov|m4v|ogv|mkv)$/i.test(f.name)){ say('That does not look like a video file.',true); return; }
  S.pendingFile=f; $('#dropT').textContent=f.name; $('#dropS').textContent=sizeText(f.size)+' · choose another file to replace it'; say('');
}
$('#file').addEventListener('change',function(e){ var f=e.target.files&&e.target.files[0]; e.target.value=''; takeFile(f); });
var drop=$('#drop');
['dragenter','dragover'].forEach(function(n){ drop.addEventListener(n,function(e){ e.preventDefault(); drop.classList.add('over'); }); });
['dragleave','drop'].forEach(function(n){ drop.addEventListener(n,function(e){ e.preventDefault(); drop.classList.remove('over'); }); });
drop.addEventListener('drop',function(e){ takeFile(e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0]); });

var linkBusy=false;
function currentSource(){
  var up=$('#tab-up').getAttribute('aria-selected')==='true';
  if(up){ if(!S.pendingFile){ say('Choose a video file first.',true); return null; } return {file:S.pendingFile}; }
  var u=$('#linkin').value.trim();
  if(!/^https?:\/\//i.test(u)){ say('Paste a full link that starts with https://',true); return null; }
  return {url:u};
}
async function openInEditor(){
  if(linkBusy||S.busy) return;
  var src=currentSource(); if(!src) return;
  if(src.file){ S.projectEdit=null; openSource({url:URL.createObjectURL(src.file),name:src.file.name,file:src.file}); return; }
  linkBusy=true; $('#linkcancel').hidden=false; say('Contacting the site…');
  try{
    var r=await postJSON('/api/resolve',{url:src.url}); S.fetchId=r.id; var j;
    for(;;){
      await sleep(700);
      if(S.fetchId!==r.id) return;
      j=await api('/api/jobs/'+r.id);
      if(j.state==='error') throw new Error(j.error||'The download failed.');
      if(j.state==='ready') break;
      say(j.state==='resolving'?'Reading the link…':j.state==='preparing'?'Preparing the video…':'Downloading'+(j.title?' “'+j.title+'”':'')+' '+Math.round(j.pct*100)+'%');
    }
    S.fetchId=null; S.projectEdit=null;
    await openSource({url:'/media/'+r.id,name:j.title||'video',serverId:r.id});
  }catch(err){ if(err.status===401) showLogin(); else say(err.message,true); }
  finally{ linkBusy=false; $('#linkcancel').hidden=true; }
}
$('#openEditor').addEventListener('click',openInEditor);
$('#linkform').addEventListener('submit',function(e){ e.preventDefault(); if(window.__klickGet) window.__klickGet(); });
$('#linkcancel').addEventListener('click',function(){
  if(S.fetchId){ fetch('/api/jobs/'+S.fetchId,{method:'DELETE'}).catch(function(){}); S.fetchId=null; say('Cancelled.'); }
  if(S.xhr){ try{S.xhr.abort()}catch(e){} }
});

/* ---------- upload a local file to the server when it is needed ---------- */
function uploadFile(file,onPct){
  return new Promise(function(res,rej){
    var x=new XMLHttpRequest(); S.xhr=x;
    x.open('PUT','/api/upload?name='+encodeURIComponent(file.name||'video.mp4'));
    x.upload.onprogress=function(e){ if(e.lengthComputable) onPct(e.loaded/e.total); };
    x.onload=function(){ S.xhr=null; var j=null; try{j=JSON.parse(x.responseText)}catch(e){} if(x.status>=200&&x.status<300&&j) res(j); else { var er=new Error((j&&j.error)||'The upload failed ('+x.status+')'); er.status=x.status; rej(er); } };
    x.onerror=function(){ S.xhr=null; rej(new Error('The upload failed. Check your connection.')); };
    x.onabort=function(){ S.xhr=null; var er=new Error('Cancelled.'); er.cancelled=true; rej(er); };
    x.send(file);
  });
}
async function ensureUploaded(){
  if(S.serverId) return;
  if(!S.file) throw new Error('This video is no longer on the server. Load it again.');
  task('Uploading the video…',0);
  var up=await uploadFile(S.file,function(p){ task('Uploading the video… '+Math.round(p*100)+'%',p); });
  S.serverId=up.id;
}

/* ---------- transcript ---------- */
async function ensureTranscript(){
  if(S.tr) return;
  await ensureUploaded();
  task('Transcribing…',0);
  await postJSON('/api/transcribe',{id:S.serverId,language:$('#lang').value});
  for(;;){
    await sleep(900);
    var j=await api('/api/transcribe/'+S.serverId);
    if(j.state==='error') throw new Error(j.error||'The transcription failed.');
    if(j.state==='ready'){
      S.tr={words:j.words.map(function(w){return {w:w.w,s:w.s,e:w.e,del:false}}),language:j.language,engine:j.engine};
      S.cutR=[]; renderTranscript(); renderCuts();
      taskDone('Transcript ready · '+S.tr.words.length+' words'); return;
    }
    task('Transcribing… '+Math.round((j.pct||0)*100)+'%',j.pct||0);
  }
}
async function guard(fn){
  if(S.busy) return; S.busy=true;
  try{ await fn(); }
  catch(err){ if(err.status===401) showLogin(); else if(!err.cancelled) taskErr(err.message); else taskDone('Cancelled.'); }
  finally{ S.busy=false; }
}
$('#trGo').addEventListener('click',function(){ guard(async function(){ await ensureTranscript(); }); });
$('#lang').addEventListener('change',function(){
  if(!S.tr) return;
  S.tr=null; S.cutR=[]; S.sugs=[]; renderTranscript(); renderCuts(); renderSugs();
  taskDone('Language changed. The video will be transcribed again the next time you use captions, the transcript or AI clips.',6000);
});

var tspans=[], outQueued=false;
function renderTranscript(){
  var box=$('#transcript'); box.textContent=''; tspans=[];
  $('#trEmpty').hidden=!!S.tr; $('#trBody').hidden=!S.tr;
  if(!S.tr) return;
  var frag=document.createDocumentFragment(), p=el('p'), sent=0;
  S.tr.words.forEach(function(w,i){
    var sp=el('span','tw',w.w); sp.dataset.i=i; tspans.push(sp); p.appendChild(sp); p.appendChild(document.createTextNode(' '));
    var nx=S.tr.words[i+1], endS=/[.?!…]["')\]]?$/.test(w.w);
    if(endS) sent++;
    if(nx&&((endS&&sent>=3)||nx.s-w.e>2)){ frag.appendChild(p); p=el('p'); sent=0; }
  });
  frag.appendChild(p); box.appendChild(frag);
  refreshWordClasses();
}
function refreshWordClasses(){
  if(!S.tr) return;
  S.tr.words.forEach(function(w,i){ var sp=tspans[i]; if(!sp) return; sp.classList.toggle('del',w.del); sp.classList.toggle('out',w.e<=S.inT||w.s>=S.outT); });
}
function scheduleOut(){ if(outQueued||!S.tr) return; outQueued=true; requestAnimationFrame(function(){ outQueued=false; refreshWordClasses(); }); }
function recomputeCuts(){
  var r=[]; if(S.tr){ S.tr.words.forEach(function(w){ if(!w.del) return; var l=r[r.length-1]; if(l&&w.s-l[1]<0.15) l[1]=Math.max(l[1],w.e); else r.push([w.s,w.e]); }); }
  S.cutR=r; renderCuts(); refreshWordClasses(); renderSugs();
}
function wordAt(t){
  var w=S.tr.words, lo=0, hi=w.length-1, ans=-1;
  while(lo<=hi){ var m=(lo+hi)>>1; if(w[m].s<=t){ ans=m; lo=m+1; } else hi=m-1; }
  return (ans>=0&&t<w[ans].e+0.4)?ans:-1;
}
function followWord(t){
  if(!S.tr) return;
  var i=wordAt(t); if(i===liveW) return;
  if(liveW>=0&&tspans[liveW]) tspans[liveW].classList.remove('live');
  liveW=i; if(i>=0&&tspans[i]){ tspans[i].classList.add('live'); scrollToLive(false); }
}
function scrollToLive(force){
  if(!S.tr||liveW<0||!tspans[liveW]||$('#pn-tr').hidden) return;
  if(!force&&!$('#trFollow').checked) return;
  var box=$('#transcript'), sp=tspans[liveW], top=sp.offsetTop-box.offsetTop;
  if(force||top<box.scrollTop+20||top>box.scrollTop+box.clientHeight-40) box.scrollTop=top-box.clientHeight/2;
}
function selectedWords(){
  var sel=window.getSelection(), out=[]; if(!sel||sel.isCollapsed||!S.tr) return out;
  for(var i=0;i<tspans.length;i++){ if(sel.containsNode(tspans[i],true)) out.push(i); }
  return out;
}
function setDel(idx,val){ idx.forEach(function(i){ S.tr.words[i].del=val; }); recomputeCuts(); }
$('#trCut').addEventListener('click',function(){ var s=selectedWords(); if(!s.length){ taskDone('Select some words in the transcript first.'); return; } setDel(s,true); window.getSelection().removeAllRanges(); });
$('#trRestore').addEventListener('click',function(){ var s=selectedWords(); if(!s.length){ taskDone('Select some words in the transcript first.'); return; } setDel(s,false); window.getSelection().removeAllRanges(); });
$('#trRestoreAll').addEventListener('click',function(){ if(!S.tr) return; S.tr.words.forEach(function(w){w.del=false}); recomputeCuts(); });
$('#transcript').addEventListener('click',function(e){
  var sp=e.target.closest('.tw'); if(!sp) return;
  var sel=window.getSelection(); if(sel&&!sel.isCollapsed) return;
  vid.pause(); seek(S.tr.words[+sp.dataset.i].s);
});
$('#transcript').addEventListener('dblclick',function(e){
  var sp=e.target.closest('.tw'); if(!sp) return;
  var w=S.tr.words[+sp.dataset.i]; w.del=!w.del; window.getSelection().removeAllRanges(); recomputeCuts();
});

/* ---------- auto captions from the transcript ---------- */
function genCues(a,b){
  if(!S.tr) return [];
  var per=+$('#perCue').value||4, maxChars=reframed()?26:42;
  var ws=S.tr.words.filter(function(w){ var m=(w.s+w.e)/2; return !w.del&&m>=a&&m<=b; });
  var out=[],cur=[];
  function flush(){ if(!cur.length) return; out.push({start:cur[0].s,end:cur[cur.length-1].e,text:cur.map(function(w){return w.w}).join(' '),words:cur.map(function(w){return {w:w.w,s:w.s,e:w.e}})}); cur=[]; }
  ws.forEach(function(w){
    if(cur.length){
      var prev=cur[cur.length-1], chars=cur.reduce(function(n,x){return n+x.w.length+1},0)+w.w.length;
      if(cur.length>=per||w.s-prev.e>0.6||chars>maxChars||/[.?!…]["')\]]?$/.test(prev.w)) flush();
    }
    cur.push(w);
  });
  flush();
  out.forEach(function(c,i){ var nx=out[i+1]; c.end=Math.min(c.end+0.15,nx?nx.start-0.01:b); if(c.end<=c.start) c.end=c.start+0.1; });
  return out;
}
$('#genCap').addEventListener('click',function(){ guard(async function(){
  await ensureTranscript();
  var list=genCues(S.inT,S.outT);
  if(!list.length){ taskErr('No speech was found inside the clip.'); return; }
  S.cues=[]; list.forEach(function(c){ addCue(c.start,c.end,c.text,c.words); });
  subKey=''; renderList(); renderTrack(); updateSub(vid.currentTime); taskDone(list.length+' captions written.');
}); });

/* ---------- AI clips ---------- */
function renderAiHint(){
  $('#aiHint').textContent='Finds the passages most likely to hold attention: a strong opening, fast delivery, emotion and lively audio. Each clip starts and ends on a full sentence.'+(caps.llm?' Claude re-ranks the top picks and writes the titles.':'');
}
function renderSugs(){
  var ol=$('#sugs'); ol.textContent=''; $('#allRow').hidden=!S.sugs.length;
  S.sugs.forEach(function(c,i){
    var li=el('li','sug'+((Math.abs(S.inT-c.start)<0.05&&Math.abs(S.outT-c.end)<0.05)?' on':''));
    var sc=el('div','score'); sc.style.setProperty('--p',c.score); sc.appendChild(el('span','',String(c.score)));
    var body=el('div'); body.appendChild(el('h3','',c.title));
    body.appendChild(el('div','meta',fmtShort(c.start)+' to '+fmtShort(c.end)+' · '+Math.round(c.end-c.start)+' s'));
    body.appendChild(el('p','',c.reason));
    var acts=el('div','acts'), use=el('button','btn sm','Use this clip'), pv=el('button','btn ghost sm','Preview');
    use.type='button'; pv.type='button';
    use.addEventListener('click',function(){ useSug(i); }); pv.addEventListener('click',function(){ vid.pause(); setRange(c.start,c.end); seek(c.start); togglePlay(); });
    acts.appendChild(use); acts.appendChild(pv); body.appendChild(acts);
    li.appendChild(sc); li.appendChild(body); ol.appendChild(li);
  });
}
$('#aiGo').addEventListener('click',function(){ guard(async function(){
  await ensureTranscript();
  var len=$('#aiLen').value.split('-').map(Number);
  task('Finding the best moments…');
  var r=await postJSON('/api/suggest',{id:S.serverId,minLen:len[0],maxLen:len[1],count:+$('#aiCount').value});
  S.sugs=r.clips; S.sugEngine=r.engine; renderSugs();
  taskDone(r.clips.length? 'Found '+r.clips.length+' clips'+(r.engine==='claude'?' (ranked by Claude)':'')+'.' : 'No good clips found. Try a different length.');
}); });
function useSug(i){
  var c=S.sugs[i]; if(!c) return;
  vid.pause(); setRange(c.start,c.end); seek(c.start);
  var list=genCues(c.start,c.end); S.cues=[]; list.forEach(function(x){ addCue(x.start,x.end,x.text,x.words); });
  if(S.extras.aiHook){ S.extras.hook=c.title; $('#hookText').value=c.title; }
  subKey=''; renderList(); renderTrack(); renderSugs(); updateSub(vid.currentTime);
  taskDone('Clip loaded with captions. Adjust it, then export.');
  player.scrollIntoView({behavior:'smooth',block:'center'});
}

/* ---------- export (done on the server) ---------- */
function cutsFor(a,b){
  var out=[]; S.cutR.forEach(function(r){ var s=Math.max(r[0],a)-a, e=Math.min(r[1],b)-a; if(e>s) out.push([s,e]); }); return out;
}
function cuesFor(a,b,list){
  var out=[];
  list.forEach(function(c){
    if(!c.text.trim()||c.end<=a||c.start>=b) return;
    var o={s:Math.max(c.start,a)-a,e:Math.min(c.end,b)-a,t:c.text.trim()};
    if(c.words&&c.words.length){
      var ws=c.words.filter(function(w){ var m=(w.s+w.e)/2; return m>=a&&m<=b; });
      if(!ws.length) return;
      o.words=ws.map(function(w){ return {w:w.w,s:w.s-a,e:w.e-a}; }); o.t=ws.map(function(w){return w.w}).join(' ');
      o.s=Math.max(0,o.words[0].s-0.05); o.e=Math.min(b-a,o.words[o.words.length-1].e+0.15);
    }
    out.push(o);
  });
  return out;
}
function buildReq(a,b,list,hook,name){
  return {id:S.serverId,start:a,end:b,cues:cuesFor(a,b,list),cuts:cutsFor(a,b),style:S.style,
    format:{ratio:S.fmt.ratio,mode:S.fmt.mode,fx:S.fmt.focus,fy:S.fmt.focus},
    extras:{hook:hook,hookSec:S.extras.hookSec,silence:S.extras.silence,silenceLevel:S.extras.silenceLevel,enhance:S.extras.enhance,broll:!!(S.extras.broll&&caps.broll)},
    height:+$('#exRes').value,name:name,title:hook||name};
}
async function renderClip(req,label){
  var r;
  try{ r=await postJSON('/api/clip',req); }
  catch(e){
    if(e.status===404&&S.file){ S.serverId=null; await ensureUploaded(); req.id=S.serverId; r=await postJSON('/api/clip',req); } else throw e;
  }
  for(;;){
    await sleep(500);
    if(S.cancel){ fetch('/api/clips/'+r.id,{method:'DELETE'}).catch(function(){}); var er=new Error('Cancelled.'); er.cancelled=true; throw er; }
    var j=await api('/api/clips/'+r.id);
    if(j.state==='error') throw new Error(j.error||'The clip could not be rendered.');
    task(label+' '+Math.round(j.pct*100)+'%',j.pct);
    if(j.state==='ready') return {id:r.id,size:j.size};
  }
}
function addResult(item){ S.results.unshift(item); renderResults(); }
function renderResults(){
  var ul=$('#results'); ul.textContent='';
  S.results.forEach(function(r){
    var li=el('li','res'), v=document.createElement('video'); v.controls=true; v.playsInline=true; v.preload='metadata'; v.src='/out/'+r.id;
    var t=el('div','rt',r.title), m=el('div','tc',r.info), a=el('a','btn sm','Save video'); a.href='/out/'+r.id+'?download=1'; a.setAttribute('download','');
    li.appendChild(v); li.appendChild(t); li.appendChild(m); li.appendChild(a); ul.appendChild(li);
  });
}
function setExporting(b){ S.busy=b; $('#exportBtn').disabled=b; $('#exportAll').disabled=b; $('#cancelBtn').hidden=!b; }
$('#exportBtn').addEventListener('click',async function(){
  if(S.busy||!S.dur) return;
  if(S.outT-S.inT<0.3){ taskErr('The clip is too short to export.'); return; }
  S.cancel=false; setExporting(true);
  try{
    await ensureUploaded();
    var hook=S.extras.hook.trim(), req=buildReq(S.inT,S.outT,S.cues,hook,baseName());
    var r=await renderClip(req,'Rendering the clip…');
    addResult({id:r.id,title:hook||baseName(),info:fmt(S.outT-S.inT)+' clip · '+sizeText(r.size)});
    taskDone('Done. Your clip is ready below.');
  }catch(err){ if(err.status===401) showLogin(); else if(err.cancelled||S.cancel) taskDone('Export cancelled.'); else taskErr(err.message); }
  finally{ setExporting(false); }
});
$('#exportAll').addEventListener('click',async function(){
  if(S.busy||!S.sugs.length) return;
  S.cancel=false; setExporting(true);
  try{
    await ensureUploaded();
    for(var i=0;i<S.sugs.length;i++){
      var c=S.sugs[i], cl=genCues(c.start,c.end).map(function(x,k){ return {id:k,start:x.start,end:x.end,text:x.text,words:x.words}; });
      var hook=S.extras.aiHook?c.title:S.extras.hook.trim();
      var r=await renderClip(buildReq(c.start,c.end,cl,hook,baseName()+' '+(i+1)),'Clip '+(i+1)+' of '+S.sugs.length+'…');
      addResult({id:r.id,title:c.title,info:'Score '+c.score+' · '+Math.round(c.end-c.start)+' s · '+sizeText(r.size)});
    }
    taskDone('All '+S.sugs.length+' clips are ready below.');
    $('#exportCard').scrollIntoView({behavior:'smooth',block:'start'});
  }catch(err){ if(err.status===401) showLogin(); else if(err.cancelled||S.cancel) taskDone('Export cancelled.'); else taskErr(err.message); }
  finally{ setExporting(false); }
});
$('#cancelBtn').addEventListener('click',function(){ S.cancel=true; if(S.xhr){ try{S.xhr.abort()}catch(e){} } });

syncControls(); applyStyle();
window.__klick={S:S,vid:vid,currentSource:currentSource,$:$,$$:$$,el:el,api:api,postJSON:postJSON,sleep:sleep,fmt:fmt,fmtShort:fmtShort,parseT:parseT,sizeText:sizeText,task:task,taskDone:taskDone,taskErr:taskErr,say:say,showLogin:showLogin,showView:showView,
  uploadFile:uploadFile,openSource:openSource,switchTab:switchTab,setRange:setRange,genCues:genCues,addCue:addCue,renderList:renderList,renderTrack:renderTrack,renderTranscript:renderTranscript,renderCuts:renderCuts,renderSugs:renderSugs,
  applyFormat:applyFormat,applyStyle:applyStyle,syncControls:syncControls,buildReq:buildReq,savePrefs:savePrefs,PRESETS:PRESETS,seek:seek,baseName:baseName,
  setHook:function(t){ S.extras.hook=t; $('#hookText').value=t; }, setLang:function(l){ $('#lang').value=l; }, resetCues:function(list){ S.cues=[]; S.nextId=1; list.forEach(function(x){ addCue(x.start,x.end,x.text,x.words); }); subKey=''; }};
})();
