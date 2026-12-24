function _fmtLoc(s){if(!s)return"";const d=new Date(s);if(isNaN(d))return String(s).replace("T"," ").slice(0,16);const z=n=>String(n).padStart(2,"0");return`${d.getFullYear()}-${z(d.getMonth()+1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;}
(()=>{
  const $=id=>document.getElementById(id),K="nv_zk",A="nv_za",C="nv_c";
  const esc=s=>String(s||"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));
  const S={sub:"view-home",file:null,job:null,es:null,pt:null,presets:[],codec:"h264",zk:localStorage.getItem(K)||"",accts:JSON.parse(localStorage.getItem(A)||"[]"),aid:""};
  if(S.accts.length)S.aid=S.accts[0].id;

  // Hard lock iOS pinch-zoom, double-tap zoom & scroll bounce
  ["gesturestart","gesturechange","gestureend"].forEach(ev=>document.addEventListener(ev,e=>e.preventDefault(),{passive:false}));
  document.addEventListener("touchmove",e=>{if(e.touches.length>1||!e.target.closest("textarea,input,select"))if(e.target&&e.target.closest&&e.target.closest(".log,#procLogs,#doneLogs,#view-settings"))return;e.preventDefault()},{passive:false});
  let lt=0;document.addEventListener("touchend",e=>{const n=Date.now();if(n-lt<280&&!e.target.closest("input,textarea"))e.preventDefault();lt=n},{passive:false});
  document.addEventListener("blur",e=>{if(/INPUT|TEXTAREA/.test(e.target.tagName))setTimeout(()=>window.scrollTo(0,0),60)},true);

  let tt;const toast=m=>{$("toastText").textContent=m;$("toast").classList.add("show");clearTimeout(tt);tt=setTimeout(()=>$("toast").classList.remove("show"),3e3)};
  const mb=b=>`${(Number(b||0)/1e6).toFixed(1)} MB`;
  const res=i=>{if(!i||!i.width)return"HD";const m=Math.max(i.width,i.height);return`${m>=3800?"4K":m>=1900?"1080p":m>=1200?"720p":i.width+"x"+i.height} ${i.fps||30}fps`};
  const show=id=>{
    document.querySelectorAll(".view").forEach(v=>v.classList.remove("active"));
    $(id).classList.add("active");
    if(id!=="view-schedule"&&id!=="view-settings")S.sub=id;
    document.querySelectorAll(".nb").forEach(b=>{
      const t=b.dataset.tab;
      b.classList.toggle("active",(id==="view-schedule"&&t==="schedule")||(id==="view-settings"&&t==="settings")||(id!=="view-schedule"&&id!=="view-settings"&&t==="home"));
    });
    window.scrollTo(0,0);
  };
  const stop=()=>{if(S.es){S.es.close();S.es=null}if(S.pt){clearInterval(S.pt);S.pt=null}};
  const logs=(el,arr)=>{el.innerHTML=(arr||[]).map(l=>`<div class="ll"><span class="lt">${esc(l.time)}</span><span class="lo">&#10003;</span><span>${esc(l.text)}</span></div>`).join("");el.scrollTop=el.scrollHeight;};
let _preLogs=[],_doneWait=0,_qRem=3;const _nowT=()=>new Date().toTimeString().slice(0,8);const _pushPre=m=>{_preLogs.push({time:_nowT(),text:m});const e=$("procLogs");if(e)logs(e,_preLogs);};const _mergeLogs=a=>[..._preLogs,...(a||[])];
  const capCnt=()=>{$("capCount").textContent=`${$("captionInput").value.length}/2200`};

  async function syncQuota(){
    try{const q=await(await fetch("/api/quota")).json();if(typeof q.remaining==="number")_qRem=q.remaining;const p=$("quotaPill");p.textContent=`${q.remaining}/${q.limit}`;p.className=`pill ${q.remaining>0?"pill-ok":"pill-beta"}`}catch{}
  }
  function drawChips(act){
    const b=$("presetChips");b.innerHTML="";
    S.presets.slice(0,5).forEach(p=>{
      const bt=document.createElement("button");bt.type="button";bt.className=`chip ${p.id===act?"active":""}`;bt.textContent=p.label;
      bt.onclick=async()=>{
        const r=await(await fetch("/api/caption/preset",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({filename:S.job?.filename||"",category:p.id,info:S.job?.outputInfo||{}})})).json();
        $("captionInput").value=r.text;capCnt();drawChips(p.id);
      };b.appendChild(bt);
    });
  }
  async function initHealth(){try{const h=await(await fetch("/api/health")).json();S.presets=h.presets||[];drawChips("auto")}catch{}}

  function setUpStep(id,lbl,st){const e=$(id);e.className=`stp ${st}`;e.textContent=st==="done"?`${lbl} ✓`:st==="active"?`${lbl} •`:lbl}
  function applyUp(j){
    const u=j.upload;if(!u)return;
    setUpStep("up-connect","Connect",u.phase==="connect"?"active":"done");
    setUpStep("up-transfer","Transfer",u.phase==="transfer"?"active":(u.phase==="verify"||u.phase==="done")?"done":"");
    setUpStep("up-verify","Verify",u.phase==="verify"?"active":u.phase==="done"?"done":"");
    $("upPct").textContent=`${u.percent||0}%`;$("upBar").style.width=`${u.percent||0}%`;
    $("upSpeed").textContent=`${(u.speedMBs||0).toFixed(1)} MB/s`;
    $("upBytes").textContent=`${(u.bytesSent/1e6).toFixed(1)} / ${(u.totalBytes/1e6).toFixed(1)} MB`;
    $("upEta").textContent=u.phase==="verify"?"Verifying...":u.phase==="done"?"Complete":"Transferring...";
  }
  function applyJob(j){const _k=j.id||S.job||"c";if(S._pj!==_k){S._pj=_k;S._pm=0;}if(typeof j.progress==="number"){S._pm=Math.max(S._pm||0,j.progress);j.progress=S._pm;}
    S.job=j;
    if(j.status==="queued"||j.status==="processing"){
      if(S.sub!=="view-process")show("view-process");
      $("procTitle").textContent=j.status==="queued"?`Queued (#${j.position||1})`:"Processing Video";
      $("procBadge").innerHTML=`<span class="dot pulse"></span>${j.status==="queued"?"Queue #"+(j.position||1):"Live"}`;
      $("procSub").textContent=`${j.filename} • ${mb(j.inputInfo?.sizeBytes)}`;
      $("procPct").textContent=`${j.progress||0}%`;$("procBar").style.width=`${j.progress||0}%`;
      $("procEta").textContent=j.status==="queued"?"Waiting in 1-by-1 queue...":(j.etaSec?`Est: ~${j.etaSec}s`:"Processing...");
      let dc=0;[["enhance","Enhance"],["grading","Grading"],["captions","Captions"],["bypass","Bypass"]].forEach(([k,l])=>{
        const st=j.stages?.[k]||"pending",el=$(`st-${k}`);
        el.className=`stp ${st==="done"?"done":st==="active"?"active":""}`;
        el.textContent=st==="done"?`${l} ✓`:st==="active"?`${l} •`:l;if(st==="done")dc++;
      });
      $("procStep").textContent=`Stage ${Math.min(4,dc+1)} / 4`;logs($("procLogs"),_mergeLogs(j.logs));
    }else if(j.status==="done"){
      if(j.upload&&j.upload.phase&&j.upload.phase!=="error")applyUp(j);
      else if(S.sub==="view-process"){
        $("doneSub").textContent=`${j.filename} • Ready to save or post`;
        $("doneRes").textContent=res(j.outputInfo);$("doneSize").textContent=mb(j.outputInfo?.sizeBytes);
        logs($("doneLogs"),_mergeLogs(j.logs));void(!_doneWait&&(_doneWait=setTimeout(()=>{_doneWait=0;show("view-done");const dl=$("doneLogs");if(dl)dl.scrollTop=dl.scrollHeight;syncQuota();},850)));
      }
    }else if(j.status==="error"){stop();toast(j.error||"Render failed.");show("view-home")}
  }
  function watchJob(id){if(_doneWait){clearTimeout(_doneWait);_doneWait=0;}
    stop();
    try{
      const es=new EventSource(`/api/jobs/${id}/stream`),on=e=>{try{applyJob(JSON.parse(e.data))}catch{}};
      es.addEventListener("state",on);es.addEventListener("done",on);es.addEventListener("error",on);S.es=es;
    }catch{}
    S.pt=setInterval(async()=>{if(!S.job||(S.job.status==="done"&&!S.job.upload))return;try{const r=await fetch(`/api/jobs/${id}`);if(r.ok)applyJob(await r.json())}catch{}},1800);
  }

  $("dropzone").onclick=()=>$("fileInput").click();
  $("fileInput").onchange=e=>{
    const f=e.target.files?.[0];if(!f)return;
    if(f.size>100*1024*1024){toast("File exceeds 100 MB limit.");e.target.value="";return}
    S.file=f;$("dropzone").classList.add("selected");$("dzTitle").textContent=f.name;
    $("dzMeta").textContent=`${mb(f.size)} • Ready to process`;$("dzChange").classList.remove("hidden");$("btnProcess").disabled=false;
    toast(`${f.name} (${mb(f.size)})`);
    const v=document.createElement("video");v.preload="metadata";
    v.onloadedmetadata=()=>{URL.revokeObjectURL(v.src);const d=Math.round(v.duration||0),r=v.videoHeight>=2160?"4K":v.videoHeight>=1080?"1080p":`${v.videoHeight}p`;$("dzMeta").textContent=`${mb(f.size)} • ${r} • ${d}s`;if(d>90){toast("Exceeds 90s limit.");$("btnProcess").disabled=true}};
    v.src=URL.createObjectURL(f);
  };

  $("btnProcess").onclick=()=>{
    if(!S.file)return;_preLogs=[];S._pm=0;if($("procLogs"))$("procLogs").innerHTML="";$("btnProcess").disabled=true;show("view-process");
    $("procTitle").textContent="Uploading Source";$("procSub").textContent=`${S.file.name} • ${mb(S.file.size)}`;
    $("procPct").textContent="0%";$("procBar").style.width="0%";$("procEta").textContent="Uploading...";$("procLogs").innerHTML="";
    const fd=new FormData();fd.append("video",S.file);fd.append("codec","h264");
    const x=new XMLHttpRequest();x.open("POST","/api/jobs");let _um=0;if(x.upload){x.upload.addEventListener("progress",ev=>{if(!ev.lengthComputable)return;const p=Math.round(ev.loaded*100/ev.total);if(p>=_um+25&&p<100){_um=Math.floor(p/25)*25;_pushPre("Uploading video ("+p+"%)");}});x.upload.addEventListener("load",()=>_pushPre("Upload complete (100%)"));}
    x.upload.onprogress=ev=>{if(ev.lengthComputable){const p=Math.round(ev.loaded/ev.total*100);$("procPct").textContent=`${p}%`;$("procBar").style.width=`${p}%`}};
    x.onload=()=>{syncQuota();let d={};try{d=JSON.parse(x.responseText)}catch{}if(x.status>=200&&x.status<300&&d.jobId){applyJob(d.job);watchJob(d.jobId)}else{toast(d.error||"Upload failed.");$("btnProcess").disabled=false;show("view-home")}};
    x.onerror=()=>{syncQuota().then(()=>toast(_qRem<=0?"Daily limit reached (0/3). Resets at 00:00 WIB.":"Network error."));$("btnProcess").disabled=false;show("view-home")};x.send(fd);
  };

  const reset=()=>{stop();S.file=null;S.job=null;$("fileInput").value="";$("dropzone").classList.remove("selected");$("dzTitle").textContent="Upload Video";$("dzMeta").textContent="MP4, MOV • Max 100 MB (90s) • 3/day";$("dzChange").classList.add("hidden");$("btnProcess").disabled=true;show("view-home")};
  $("btnSave").onclick=()=>{if(S.job)location.href=`/api/jobs/${S.job.id}/download`};
  $("btnReset").onclick=reset;$("btnBackHome").onclick=reset;$("btnBackDone").onclick=()=>show("view-done");

  function drawPostAcct(){
    const b=$("postAcctBox");
    if(!S.accts.length){b.innerHTML=`<div class="row"><div style="display:flex;align-items:center;gap:8px"><div class="ava">!</div><div><div style="font-weight:700;font-size:13px">No TikTok Account</div><div class="sub">Add Zernio API key in Settings</div></div></div><button class="pill pill-ok" id="qSet" type="button">Setup</button></div>`;$("qSet").onclick=()=>show("view-settings");return}
    const sel=S.accts.find(a=>a.id===S.aid)||S.accts[0];S.aid=sel.id;
    b.innerHTML=`<div class="row"><div style="display:flex;align-items:center;gap:8px"><div class="ava">&#9834;</div><div><div style="font-weight:700;font-size:13px">@${esc(sel.username)}</div><div class="sub">Connected via Zernio</div></div></div><span class="pill pill-ok">Active</span></div>`+(S.accts.length>1?`<select id="aSel">${S.accts.map(a=>`<option value="${esc(a.id)}" ${a.id===sel.id?"selected":""}>@${esc(a.username)}</option>`).join("")}</select>`:"");
    if($("aSel"))$("aSel").onchange=()=>{S.aid=$("aSel").value;drawPostAcct()};
  }
  $("btnGoPost").onclick=()=>{
    if(!S.job)return;drawPostAcct();$("captionInput").value=S.job.caption?.text||"#novedia #fyp";capCnt();
    drawChips(S.job.caption?.category||"auto");$("postQual").textContent=`${res(S.job.outputInfo)} • Novedia Engine`;
    $("schedDrawer").classList.add("hidden");const tz=Intl.DateTimeFormat().resolvedOptions().timeZone||"Asia/Jakarta";
    $("tzLabel").textContent=tz;const d=new Date(Date.now()+36e5);d.setMinutes(d.getMinutes()-d.getTimezoneOffset());$("schedDateTime").value=d.toISOString().slice(0,16);show("view-post");
  };
  $("captionInput").oninput=capCnt;$("btnToggleSched").onclick=()=>$("schedDrawer").classList.toggle("hidden");

  async function publish(mode){
    if(!S.zk||!S.aid){toast("Connect Zernio API key in Settings.");return show("view-settings")}
    const sel=S.accts.find(a=>a.id===S.aid)||S.accts[0],tz=Intl.DateTimeFormat().resolvedOptions().timeZone||"Asia/Jakarta",sf=mode==="schedule"?$("schedDateTime").value:null;
    if(mode==="schedule"&&!sf)return toast("Select schedule date & time.");
    $("upTitle").textContent=mode==="schedule"?"Scheduling on TikTok":"Uploading to TikTok";$("upAcct").textContent=`@${sel.username}`;
    $("upPct").textContent="5%";$("upBar").style.width="5%";show("view-uploading");
    try{
      const r=await fetch("/api/zernio/publish",{method:"POST",headers:{"Content-Type":"application/json","X-Zernio-Key":S.zk},body:JSON.stringify({jobId:S.job.id,accountId:S.aid,caption:$("captionInput").value,mode,scheduledFor:sf?`${sf}:00`:undefined,timezone:tz})});
      const d=await r.json();if(!r.ok)throw new Error(d.error||"Publish failed");
      stop();$("okTitle").textContent=mode==="schedule"?"Scheduled Successfully":"Upload Successful";
      $("okDesc").textContent=mode==="schedule"?"Queued for automatic TikTok publishing via Zernio.":"Published to TikTok in original quality.";
      $("okAcct").textContent=`@${sel.username}`;$("okStatus").textContent=mode==="schedule"?"Scheduled":"Published";
      $("okQual").textContent=`${res(S.job.outputInfo)} • Novedia Engine`;$("okTime").textContent=mode==="schedule"?sf.replace("T"," "):`Just now • ${new Date().toTimeString().slice(0,5)}`;
      $("okId").textContent=d.postId;$("btnViewTT").href=d.postUrl||"https://www.tiktok.com";show("view-success");
    }catch(e){toast(e.message||"Publish failed.");show("view-post")}
  }
  $("btnPublishNow").onclick=()=>publish("now");$("btnConfirmSched").onclick=()=>publish("schedule");

  async function loadSched(){
    const now=new Date(),nm=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
    $("schedMonth").textContent=`Zernio Queue • ${now.toLocaleString("en-US",{month:"short",year:"numeric"})}`;
    $("weekStrip").innerHTML=[-2,-1,0,1,2,3,4].map(i=>{const d=new Date(now);d.setDate(now.getDate()+i);return`<div class="dc ${i===0?"today":""}"><div class="dn">${nm[d.getDay()]}</div><div class="dd">${d.getDate()}</div></div>`}).join("");
    const l=$("schedList");
    if(!S.zk){$("schedCount").textContent="0 Queued";l.innerHTML=`<div class="card sub">Connect Zernio API key in Settings to sync schedule.</div>`;return}
    l.innerHTML=`<div class="card sub">Loading scheduled posts...</div>`;
    try{
      const r=await fetch("/api/zernio/scheduled",{headers:{"X-Zernio-Key":S.zk}}),d=await r.json();if(!r.ok)throw new Error(d.error||"Failed");
      const ps=d.posts||[];$("schedCount").textContent=`${ps.length} Queued`;
      l.innerHTML=ps.length?ps.slice(0,3).map(p=>`<div class="card"><div class="row"><strong style="font-size:12.5px">${esc((p.content||"Scheduled Video").slice(0,32))}</strong><span class="pill pill-ok">Ready</span></div><div class="sub">${esc(_fmtLoc(p.scheduledFor))}</div></div>`).join(""):`<div class="card sub">No scheduled uploads yet.</div>`;
    }catch(e){l.innerHTML=`<div class="card sub">${esc(e.message)}</div>`}
  }
  $("btnAddNew").onclick=()=>show(S.sub);

  function drawSet(){
    $("zernioKeyInput").value=S.zk;const on=Boolean(S.zk&&S.accts.length);
    $("zernioStatusPill").className=`pill ${on?"pill-ok":""}`;$("zernioStatusPill").textContent=on?"Connected":"Offline";
    $("settingsAcctList").textContent=S.accts.length?`Synced: ${S.accts.map(a=>"@"+a.username).join(", ")}`:"No TikTok account synced.";
    
  }
  $("btnEye").onclick=()=>{const i=$("zernioKeyInput");i.type=i.type==="password"?"text":"password"};
  
  
  $("btnTestKey").onclick=async()=>{
    const k=$("zernioKeyInput").value.trim();
    if(!k){localStorage.removeItem(K);localStorage.removeItem(A);S.zk="";S.accts=[];S.aid="";drawSet();return toast("API key cleared.")}
    $("btnTestKey").textContent="Testing...";
    try{
      const r=await fetch("/api/zernio/test",{method:"POST",headers:{"X-Zernio-Key":k}}),d=await r.json();if(!r.ok)throw new Error(d.error||"Invalid key");
      S.zk=k;S.accts=d.accounts||[];S.aid=S.accts[0]?.id||"";localStorage.setItem(K,k);localStorage.setItem(A,JSON.stringify(S.accts));
      drawSet();toast(`Connected (${S.accts.length} TikTok account${S.accts.length===1?"":"s"})`);
    }catch(e){toast(e.message||"Connection failed.")}finally{$("btnTestKey").textContent="Save & Test Connection"}
  };

  document.querySelectorAll(".nb").forEach(b=>b.onclick=()=>{const t=b.dataset.tab;if(t==="home")show(S.sub);else if(t==="schedule"){show("view-schedule");loadSched()}else{drawSet();show("view-settings")}});
  if("serviceWorker"in navigator)navigator.serviceWorker.register("/sw.js").catch(()=>{});
  drawSet();initHealth();syncQuota();
})();

;(()=>{const fi=document.querySelector('input[type="file"]');if(fi)fi.addEventListener("change",()=>{const f=fi.files&&fi.files[0];if(f)window.__selFileInfo=f.name+" ("+(f.size/1e6).toFixed(1)+" MB)";});const pb=[...document.querySelectorAll("button")].find(b=>/Process Video/i.test(b.textContent));if(pb)pb.addEventListener("click",ev=>{if(_qRem<=0){ev.stopImmediatePropagation();ev.preventDefault();toast("Daily limit reached (0/3). Resets at 00:00 WIB.");return;}const f=fi&&fi.files&&fi.files[0];if(!f)return;_preLogs=[];_pushPre("Input selected: "+f.name+" ("+(f.size/1e6).toFixed(1)+" MB)");_pushPre("Uploading video to server...");},true);})();
