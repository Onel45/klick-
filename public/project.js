/* Klick project flow: paste a link or upload, get a gallery of finished clips (the OpusClip-style path). */
(function(){
"use strict";
var K=window.__klick, S=K.S, $=K.$, $$=K.$$, el=K.el, api=K.api, postJSON=K.postJSON, sleep=K.sleep;
var KEY='klick.project', HKEY='klick.home';
var P=null, pollTok=0, cards={}, lastSync='', homeBusy=false;
var HINTS={karaoke:'The whole phrase shows and the word being spoken lights up.',pop:'Three words at a time, and the spoken word pops.',word:'One big word at a time, built for short hooks.',outline:'Bold outlined text with no box behind it.',classic:'Plain text on a dark box, like subtitles.'};
var STEPS=['download','transcribe','find','render'];

function store(k,v){ try{ if(v===null) localStorage.removeItem(k); else localStorage.setItem(k,v); }catch(e){} }
function load(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }

/* ---------- home controls ---------- */
function segSet(sel,attr,val){ $$(sel+' button').forEach(function(b){ b.setAttribute('aria-checked',b.dataset[attr]===val); }); }
function syncHome(){
  $$('#hFit option, #rFit option').forEach(function(o){ if(o.value==='follow'){ o.disabled=!window.__caps||!window.__caps.tracking; } });
  segSet('#hRatio','ratio',S.fmt.ratio); segSet('#hPreset','preset',S.style.preset);
  $('#hFit').value=S.fmt.mode; $('#hFitFld').hidden=S.fmt.ratio==='original';
  $('#hPresetHint').textContent=HINTS[S.style.preset]||'';
  var bOk=!!(window.__caps&&window.__caps.broll); $('#hBroll').disabled=!bOk; $('#hBroll').checked=bOk&&!!S.extras.broll; $('#hBrollHint').hidden=bOk;
  $('#hCol').value=S.style.color; $('#hHl').value=S.style.hl; $('#hOut').value=S.style.outline||'#000000'; $('#hHookC').value=S.style.hookColor||'#e2402b';
  $('#hHook').checked=!!S.extras.aiHook; $('#hSil').checked=!!S.extras.silence; $('#hEnh').checked=!!S.extras.enhance;
}
window.__klickCaps=function(c){
  window.__caps=c;
  if(c.tracking&&!S.fmt.userMode&&S.fmt.mode==='blur') S.fmt.mode='follow';
  if(!c.tracking&&S.fmt.mode==='follow') S.fmt.mode='blur';
  syncHome();
};
function saveHome(){ store(HKEY,JSON.stringify({len:$('#hLen').value,count:$('#hCount').value,lang:$('#hLang').value,res:$('#hRes').value,topic:$('#hTopic').value})); }
(function restoreHome(){
  try{ var h=JSON.parse(load(HKEY)||'null'); if(!h) return;
    [['hLen','len'],['hCount','count'],['hLang','lang'],['hRes','res']].forEach(function(p){ var e=$('#'+p[0]), old=e.value, v=h[p[1]]; if(!v) return; e.value=v; if(e.value!==v) e.value=old; });
    $('#hTopic').value=h.topic||'';
  }catch(e){}
})();
$$('#hRatio button').forEach(function(b){ b.addEventListener('click',function(){ S.fmt.ratio=b.dataset.ratio; K.savePrefs(); syncHome(); }); });
$('#hFit').addEventListener('change',function(e){ S.fmt.mode=e.target.value; S.fmt.userMode=true; K.savePrefs(); syncHome(); });
function setPreset(p){ S.style.preset=p; S.style.size=K.PRESETS[p].size; S.style.caps=K.PRESETS[p].caps; K.savePrefs(); syncHome(); }
$$('#hPreset button').forEach(function(b){ b.addEventListener('click',function(){ setPreset(b.dataset.preset); }); });
[['hCol','color'],['hHl','hl'],['hOut','outline'],['hHookC','hookColor']].forEach(function(p){ $('#'+p[0]).addEventListener('input',function(e){ S.style[p[1]]=e.target.value; K.savePrefs(); }); });
$('#hHook').addEventListener('change',function(e){ S.extras.aiHook=e.target.checked; K.savePrefs(); });
$('#hSil').addEventListener('change',function(e){ S.extras.silence=e.target.checked; K.savePrefs(); });
$('#hEnh').addEventListener('change',function(e){ S.extras.enhance=e.target.checked; K.savePrefs(); });
$('#hBroll').addEventListener('change',function(e){ S.extras.broll=e.target.checked; K.savePrefs(); });
['hLen','hCount','hLang','hRes'].forEach(function(id){ $('#'+id).addEventListener('change',saveHome); });
$('#hTopic').addEventListener('change',saveHome);

function readSettings(){
  var len=$('#hLen').value.split('-').map(Number);
  var from=K.parseT($('#hFrom').value), to=K.parseT($('#hTo').value);
  if(isNaN(from)) from=0; if(isNaN(to)) to=0;
  if(to>0&&to<=from){ K.say('The stop time must be after the start time.',true); return null; }
  return {minLen:len[0],maxLen:len[1],count:+$('#hCount').value,language:$('#hLang').value,topic:$('#hTopic').value.trim(),from:from,to:to,perCue:3,height:+$('#hRes').value,
    style:S.style,format:{ratio:S.fmt.ratio,mode:S.fmt.mode,fx:S.fmt.focus,fy:S.fmt.focus},
    extras:{hook:!!S.extras.aiHook,hookSec:3,silence:!!S.extras.silence,silenceLevel:S.extras.silenceLevel,enhance:!!S.extras.enhance,broll:!!(S.extras.broll&&window.__caps&&window.__caps.broll)}};
}
function setHomeBusy(b){ homeBusy=b; $('#getClips').disabled=b; $('#openEditor').disabled=b; $('#linkcancel').hidden=!b; }
async function getClips(){
  if(homeBusy||S.busy) return;
  var src=K.currentSource(); if(!src) return;
  var settings=readSettings(); if(!settings) return;
  setHomeBusy(true); K.say('');
  try{
    var body={settings:settings};
    if(src.file){
      K.task('Uploading the video… 0%',0);
      var up=await K.uploadFile(src.file,function(p){ if(p>=1) K.task('Upload finished. Checking the video on the server…'); else K.task('Uploading the video… '+Math.round(p*100)+'%',p); });
      $('#toast').hidden=true; body.sourceId=up.id;
    } else body.url=src.url;
    var r=await postJSON('/api/projects',body);
    store(KEY,r.id); P=null; cards={}; $('#gallery').textContent=''; lastSync='';
    K.showView('project'); poll(r.id);
  }catch(err){
    $('#toast').hidden=true;
    if(err.status===401) K.showLogin(); else if(err.cancelled) K.say('Cancelled.'); else K.say(err.message,true);
  }finally{ setHomeBusy(false); }
}
window.__klickGet=getClips;
$('#getClips').addEventListener('click',getClips);

/* ---------- polling and rendering the project view ---------- */
async function poll(id,quiet){
  var tok=++pollTok;
  while(tok===pollTok){
    var p;
    try{ p=await api('/api/projects/'+id); }
    catch(e){
      if(tok!==pollTok) return;
      if(e.status===404){ forget(); K.showView('home'); if(!quiet) K.say('Those clips have expired from the server. Start again with the link or file.',true); return; }
      if(e.status===401){ K.showLogin(); return; }
      await sleep(2500); continue;
    }
    if(tok!==pollTok) return;
    render(p);
    if(p.state!=='working'&&!p.clips.some(function(c){ return c.render.state==='working'; })) return;
    await sleep(1000);
  }
}
function forget(){ store(KEY,null); P=null; cards={}; $('#gallery').textContent=''; lastSync=''; updateResume(); }
var MSG={download:'Downloading the video',transcribe:'Listening to the video and writing a transcript',find:'Finding the strongest moments',render:'Cutting, reframing and captioning your clips'};
function render(p){
  P=p; var n=p.clips.length, ready=p.clips.filter(function(c){ return c.render.state==='ready'; }).length;
  var cur=p.step==='done'?4:Math.max(0,STEPS.indexOf(p.step));
  $$('#stepper li').forEach(function(li,i){ li.className=(i<cur||p.state==='ready'?'done':i===cur?(p.state==='error'?'bad':'on'):''); });
  var working=p.state==='working';
  $('#pTitle').textContent=working?'Making your clips':p.state==='error'?'Something went wrong':(p.title||'Your clips');
  $('#pBar').hidden=!working; if(working) $('#pBar').value=Math.min(1,(cur+(p.pct||0))/4);
  var m=$('#pMsg'); m.className='msg';
  if(working){
    var pc=Math.round((p.pct||0)*100), t=MSG[p.step]||'Working';
    if(p.step==='download'&&(p.sub==='preparing'||pc>=99)) t='Merging audio and video and checking the file';
    else if(p.step==='download') t+=' · '+pc+'%'+(p.speed?' · '+p.speed:'')+(p.eta?' · '+p.eta+' left':'');
    else if(p.step==='transcribe') t+=' · '+pc+'%';
    if(p.step==='render') t+=' · clip '+Math.min(n,ready+1)+' of '+n;
    m.textContent=t+'…'; $('#pSub').textContent=p.title?'From “'+p.title+'”':'';
  } else if(p.state==='error'){
    m.textContent=p.error||'The clips could not be made.'; m.className='msg err'; $('#pSub').textContent='';
  } else {
    m.textContent=''; $('#pSub').textContent=n+(n===1?' clip':' clips')+' from “'+(p.title||'your video')+'” · ranked '+(p.engine==='claude'?'with Claude':'by Klick')+(p.language?' · '+p.language:'');
  }
  $('#pCancel').hidden=!working;
  var z=$('#pZip'); z.hidden=!ready; if(ready){ z.href='/api/projects/'+p.id+'/zip'; z.textContent='Download all ('+ready+')'; }
  var rs=$('#restyle'); rs.hidden=working||!ready;
  var sig=JSON.stringify([p.id,p.settings.style.preset,p.settings.style.color,p.settings.style.hl,p.settings.style.outline,p.settings.style.hookColor,p.settings.format.ratio,p.settings.format.mode,p.settings.extras.broll]);
  if(sig!==lastSync){ lastSync=sig; segSet('#rPreset','preset',p.settings.style.preset); var ps=p.settings.style; $('#rCol').value=ps.color; $('#rHl').value=ps.hl; $('#rOut').value=ps.outline; $('#rHookC').value=ps.hookColor; $('#rRatio').value=p.settings.format.ratio; $('#rFit').value=p.settings.format.mode; $('#rBroll').checked=!!p.settings.extras.broll; $('#rBroll').disabled=!(window.__caps&&window.__caps.broll); }
  drawGallery(p);
}
function arOf(p){ var r=p.settings.format.ratio; return r==='9:16'?[9,16]:r==='1:1'?[1,1]:r==='4:5'?[4,5]:[16,9]; }
function bars(sc){
  var box=el('div','bars');
  [['Hook','hook'],['Pace','pace'],['Emotion','emotion'],['Energy','energy']].forEach(function(k){
    var v=Math.round((sc&&sc[k[1]])||0), r=el('div','bar'); r.appendChild(el('span','',k[0]));
    var tr=el('i'); var f=el('b'); f.style.width=Math.max(4,Math.min(100,v))+'%'; tr.appendChild(f); r.appendChild(tr); r.appendChild(el('em','',String(v))); box.appendChild(r);
  });
  return box;
}
function makeCard(c){
  var li=el('li','clip'), refs={li:li};
  refs.v=el('div','vwrap'); li.appendChild(refs.v);
  var body=el('div','cbody'); li.appendChild(body);
  var top=el('div','ctop'); refs.score=el('div','score'); refs.scoreN=el('span'); refs.score.appendChild(refs.scoreN); top.appendChild(refs.score);
  var tt=el('div','ctitle'); refs.title=el('h3'); refs.meta=el('div','meta'); tt.appendChild(refs.title); tt.appendChild(refs.meta); top.appendChild(tt); body.appendChild(top);
  refs.barsBox=el('div'); body.appendChild(refs.barsBox);
  refs.desc=el('p','desc'); body.appendChild(refs.desc);
  refs.tags=el('div','tags'); body.appendChild(refs.tags);
  refs.cred=el('p','credit'); body.appendChild(refs.cred);
  var acts=el('div','cacts');
  refs.copy=el('button','btn ghost sm','Copy caption'); refs.copy.type='button';
  refs.dl=el('a','btn sm','Download'); refs.dl.setAttribute('download','');
  refs.edit=el('button','btn ghost sm','Edit captions'); refs.edit.type='button';
  acts.appendChild(refs.dl); acts.appendChild(refs.edit); acts.appendChild(refs.copy); body.appendChild(acts);
  refs.copy.addEventListener('click',function(){
    var cl=P&&P.clips[c.i]; if(!cl) return;
    var text=cl.title+'\n\n'+cl.description+'\n\n'+cl.hashtags.map(function(h){ return '#'+h; }).join(' ');
    (navigator.clipboard?navigator.clipboard.writeText(text):Promise.reject()).then(function(){ refs.copy.textContent='Copied'; setTimeout(function(){ refs.copy.textContent='Copy caption'; },1800); })
      .catch(function(){ K.taskErr('Copying is blocked here. Select the text on the card and copy it by hand.'); });
  });
  refs.edit.addEventListener('click',function(){ editClip(c.i); });
  return refs;
}
function drawGallery(p){
  var ul=$('#gallery');
  p.clips.forEach(function(c){
    var r=cards[c.i]; if(!r){ r=cards[c.i]=makeCard(c); ul.appendChild(r.li); }
    var a=arOf(p); r.v.style.setProperty('--ar',a[0]+'/'+a[1]); r.v.style.setProperty('--arn',(a[0]/a[1]).toFixed(4));
    var rd=c.render, key=rd.state+'|'+(rd.clipId||'');
    if(r.key!==key){
      r.key=key; r.v.textContent=''; r.vid=null; r.pend=null;
      if(rd.state==='ready'&&rd.clipId){
        var v=document.createElement('video'); v.controls=true; v.playsInline=true; v.preload='metadata'; v.src='/out/'+rd.clipId; r.v.appendChild(v); r.vid=v;
      } else { r.pend=el('div','pend'+(rd.state==='error'?' bad':'')); r.v.appendChild(r.pend); }
    }
    if(r.pend){
      r.pend.textContent=rd.state==='error'?(rd.error||'This clip could not be rendered.'):rd.state==='queued'?'Waiting…':'Rendering '+Math.round((rd.pct||0)*100)+'%';
    }
    var ready=rd.state==='ready'&&rd.clipId;
    r.dl.hidden=!ready; if(ready) r.dl.href='/out/'+rd.clipId+'?download=1';
    r.edit.disabled=p.state==='working';
    r.scoreN.textContent=c.score; r.score.style.setProperty('--p',c.score);
    if(r.title.textContent!==c.title) r.title.textContent=c.title;
    r.meta.textContent=K.fmtShort(c.start)+' to '+K.fmtShort(c.end)+' · '+Math.round(c.end-c.start)+' s';
    var bk=JSON.stringify(c.scores); if(r.bk!==bk){ r.bk=bk; r.barsBox.textContent=''; r.barsBox.appendChild(bars(c.scores)); }
    r.desc.textContent=c.description||c.reason||'';
    var ck=JSON.stringify([rd.credits,rd.note]); if(r.ck!==ck){ r.ck=ck; r.cred.textContent=''; var cr=[],sn={}; (rd.credits||[]).forEach(function(x){ var k=x.user+x.url; if(!sn[k]){ sn[k]=1; cr.push(x); } });
      if(cr.length){ r.cred.appendChild(document.createTextNode('B-roll: ')); cr.forEach(function(x,i){ if(i) r.cred.appendChild(document.createTextNode(', ')); var a=el('a','',x.user); a.href=x.url; a.target='_blank'; a.rel='noopener noreferrer'; r.cred.appendChild(a); }); r.cred.appendChild(document.createTextNode(' on '+(cr[0].src||'Pexels'))); }
      else if(rd.note) r.cred.textContent=rd.note;
      r.cred.hidden=!r.cred.textContent; }
    var tk=(c.hashtags||[]).join(','); if(r.tk!==tk){ r.tk=tk; r.tags.textContent=''; (c.hashtags||[]).forEach(function(h){ r.tags.appendChild(el('span','tag','#'+h)); }); }
  });
}

/* ---------- project actions ---------- */
$('#pCancel').addEventListener('click',function(){ if(P) fetch('/api/projects/'+P.id,{method:'DELETE'}).catch(function(){}); $('#pMsg').textContent='Cancelling…'; });
$('#pNew').addEventListener('click',function(){
  pollTok++; if(P&&P.state==='working') fetch('/api/projects/'+P.id,{method:'DELETE'}).catch(function(){});
  forget(); K.say(''); K.showView('home');
});
$$('#rPreset button').forEach(function(b){ b.addEventListener('click',function(){ segSet('#rPreset','preset',b.dataset.preset); }); });
$('#rApply').addEventListener('click',async function(){
  if(!P||P.state==='working') return;
  var cur=$$('#rPreset button').filter(function(b){ return b.getAttribute('aria-checked')==='true'; })[0], preset=cur?cur.dataset.preset:P.settings.style.preset;
  var style=Object.assign({},P.settings.style,{color:$('#rCol').value,hl:$('#rHl').value,outline:$('#rOut').value,hookColor:$('#rHookC').value}); if(preset!==style.preset){ style.preset=preset; style.size=K.PRESETS[preset].size; style.caps=K.PRESETS[preset].caps; }
  var format=Object.assign({},P.settings.format,{ratio:$('#rRatio').value,mode:$('#rFit').value});
  var extras=Object.assign({},P.settings.extras,{broll:$('#rBroll').checked});
  try{ await postJSON('/api/projects/'+P.id+'/restyle',{style:style,format:format,extras:extras}); lastSync=''; poll(P.id); }
  catch(err){ if(err.status===401) K.showLogin(); else K.taskErr(err.message); }
});

/* ---------- edit one clip in the full editor, then send it back ---------- */
async function editClip(i){
  var c=P&&P.clips[i]; if(!c||P.state==='working') return;
  var set=P.settings; pollTok++;
  K.task('Opening the editor…');
  S.projectEdit={id:P.id,i:i};
  Object.assign(S.style,set.style); S.fmt.ratio=set.format.ratio; S.fmt.mode=set.format.mode; S.fmt.focus=set.format.fx;
  S.extras.broll=!!set.extras.broll; S.extras.silence=set.extras.silence; S.extras.silenceLevel=set.extras.silenceLevel; S.extras.enhance=set.extras.enhance;
  var lang=set.language==='auto'?(P.language||'auto'):set.language, lsel=$('#lang'); lsel.value=lang; if(lsel.value!==lang) lsel.value='auto';
  $('#perCue').value=String(set.perCue); $('#exRes').value=String(set.height);
  try{
    await K.openSource({url:'/media/'+P.sourceId,name:P.title||'video',serverId:P.sourceId});
    if($('#editView').hidden) throw new Error('The editor could not play the original video in this browser.');
    var j=await api('/api/transcribe/'+P.sourceId);
    if(j.state!=='ready') throw new Error('The transcript is no longer available.');
    S.tr={words:j.words.map(function(w){ return {w:w.w,s:w.s,e:w.e,del:false}; }),language:j.language,engine:j.engine}; S.cutR=[];
    K.renderTranscript(); K.renderCuts();
    K.setRange(c.start,c.end);
    K.resetCues(K.genCues(c.start,c.end));
    K.setHook(set.extras.hook?c.title:'');
    K.applyFormat(); K.applyStyle(); K.syncControls(); K.renderList(); K.renderTrack(); K.seek(c.start);
    $('#lname').textContent=c.title; $('#toast').hidden=true; K.switchTab('cap');
  }catch(err){
    S.projectEdit=null; K.showView('project'); poll(P.id);
    if(err.status===401) K.showLogin(); else K.taskErr(err.message);
  }
}
window.__klickBack=function(){ S.projectEdit=null; K.showView('project'); if(P) poll(P.id,true); };
$('#updateClip').addEventListener('click',async function(){
  var pe=S.projectEdit; if(!pe||!P) return;
  if(S.outT-S.inT<0.3){ K.taskErr('The clip is too short.'); return; }
  var hook=S.extras.hook.trim(), req=K.buildReq(S.inT,S.outT,S.cues,hook,'');
  req.title=hook||P.clips[pe.i].title; req.extras.hook=hook;
  this.disabled=true;
  try{ await postJSON('/api/projects/'+pe.id+'/clips/'+pe.i+'/render',req); S.projectEdit=null; K.showView('project'); poll(pe.id,true); }
  catch(err){ if(err.status===401) K.showLogin(); else K.taskErr(err.message); }
  finally{ this.disabled=false; }
});
window.__klickView=function(v){
  var pe=!!S.projectEdit;
  if(v==='editor'){ $('#updateClip').hidden=!pe; $('#change').textContent=pe?'Back to clips':'Back'; $('#exportCard').hidden=pe; }
  if(v==='home'){ syncHome(); updateResume(); }
};

/* ---------- way back to the last clips ---------- */
var resume=el('p','resume'); resume.hidden=true;
var rb=el('button','btn ghost sm','Back to your last clips'); rb.type='button'; resume.appendChild(rb);
$('#msg').parentNode.insertBefore(resume,$('#msg'));
function updateResume(){ resume.hidden=!(P&&load(KEY)); }
rb.addEventListener('click',function(){ K.showView('project'); poll(P.id,true); });
$('#brand').addEventListener('click',function(e){ e.preventDefault(); if(S.busy||homeBusy) return; K.showView('home'); });

/* ---------- start: restore the last project if the server still has it ---------- */
syncHome();
var last=load(KEY);
if(last){ K.showView('project'); $('#pTitle').textContent='Loading your clips'; poll(last,true); }
})();
