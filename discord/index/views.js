/* eslint-disable complexity -- Owner dashboard view generation is legacy-compatible; refactor separately. */
/*
================================================================================
  ENTERPRISE DASHBOARD — Views Layer
  ธีม: Owner operations dashboard
  หน้าทั้งหมด: /, /status, /settings, /commands, /approved,
               /logs, /logs/voice, /session/:id, /docs
================================================================================
*/

const auth = require("./auth");
const { createViewHelpers } = require("./viewHelpers");
const { buildJoinCampaignPage } = require("./joinCampaignPage");
const { buildDatabaseCenterPage } = require("./databaseCenterPage");
const { presenceManager } = require("../features/presence");

// ════════════════════════════════════════════════════════════════════════════
//  🎨  SHARED CSS — ใช้ทุกหน้า
// ════════════════════════════════════════════════════════════════════════════
const { BASE_CSS } = require("./viewStyles");

// ════════════════════════════════════════════════════════════════════════════
//  🔧  HELPERS
// ════════════════════════════════════════════════════════════════════════════
const {
    escapeHtml,
    navBar,
    shell,
    toastScript
} = createViewHelpers(BASE_CSS);

function serializeForScript(data) {
    return JSON.stringify(data ?? []).replaceAll("<", String.raw`\u003c`);
}

// ════════════════════════════════════════════════════════════════════════════
//  🏠  หน้าหลัก
// ════════════════════════════════════════════════════════════════════════════
function pageHome(API_SECRET) {
    return shell("หน้าหลัก", `
<div class="container">
<h1 class="page-title gradient-text">🚀 ศูนย์ควบคุมระบบ</h1>
<p class="page-sub" id="lastUpdate">กำลังโหลด...</p>
${navBar("/")}

<div class="status-bar">
    <div class="dot" id="statusDot"></div>
    <span id="statusText" style="font-weight:700;">กำลังตรวจสอบ...</span>
    <span id="botTag" style="color:var(--text3);font-size:0.8em;margin-left:auto;"></span>
</div>

<div class="hero" id="onlineBanner" style="display:none;">
    <div class="hero-label">🟢 บอทออนต่อเนื่องมาแล้ว</div>
    <div class="hero-time" id="onlineDuration">--</div>
    <div class="hero-since" id="onlineSince">ตั้งแต่ --</div>
</div>

<div class="grid">
    <div class="stat"><div class="val" id="statUptime" style="color:var(--yellow2);">--</div><div class="lbl">⏱ System Uptime</div></div>
    <div class="stat"><div class="val" id="statSessions" style="color:var(--green2);">--</div><div class="lbl">📡 Sessions</div></div>
    <div class="stat"><div class="val" id="statPool" style="color:var(--blue2);">--</div><div class="lbl">🔌 Client Pool</div></div>
    <div class="stat"><div class="val" id="statRam" style="color:#e879f9;">-- MB</div><div class="lbl">🧠 Process RAM (RSS)</div></div>
    <div class="stat"><div class="val" id="statReconnect" style="color:var(--orange);">--</div><div class="lbl">🔄 Reconnects</div></div>
    <div class="stat"><div class="val" id="statSuccess" style="color:var(--red2);">--</div><div class="lbl">⚠️ Error Events</div></div>
</div>

<div class="card">
    <h3>📡 Sessions ที่ออนอยู่</h3>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <span style="font-size:0.82em;color:var(--text2);">ผู้ใช้ที่กำลังออนอยู่ในระบบ</span>
        <span id="sessionCount" style="font-size:0.85em;font-weight:700;color:var(--accent3);">0 / --</span>
    </div>
    <div class="progress-bg" style="margin-bottom:12px;">
        <div class="progress-fill" id="sessionBar" style="width:0%"></div>
    </div>
    <div class="reveal-bar" id="revealBar"></div>
    <div id="sessionList"><div style="color:var(--text3);text-align:center;padding:20px 0;font-size:0.85em;">ยังไม่มี session ออนอยู่</div></div>
</div>

<div class="voice-row">
    <div class="voice-box"><div class="vval" style="color:var(--green2);" id="vc_connect">0</div><div class="vlbl">🟢 เชื่อมต่อ</div></div>
    <div class="voice-box"><div class="vval" style="color:var(--blue2);" id="vc_recover">0</div><div class="vlbl">💖 กู้คืน</div></div>
    <div class="voice-box"><div class="vval" style="color:var(--yellow2);" id="vc_drop">0</div><div class="vlbl">⚡ หลุด (ด่วน)</div></div>
    <div class="voice-box"><div class="vval" style="color:var(--orange);" id="vc_disconnect">0</div><div class="vlbl">⚠️ หลุด</div></div>
    <div class="voice-box"><div class="vval" style="color:var(--red2);" id="vc_fail">0</div><div class="vlbl">💔 ล้มเหลว</div></div>
</div>

<div class="card">
    <h3>🧭 สถานะเชิงลึกของระบบเสียง</h3>
    <div class="mini-grid" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr));">
        <div class="mini-stat"><span>Client Pool</span><b id="diagClientPool">0</b></div>
        <div class="mini-stat"><span>Login Queue</span><b id="diagLoginQueue">0</b></div>
        <div class="mini-stat"><span>Recovery Queue</span><b id="diagRecoveryQueue">0</b></div>
        <div class="mini-stat"><span>Natural Timers</span><b id="diagNaturalTimers">0</b></div>
        <div class="mini-stat"><span>Auto Deaf Timers</span><b id="diagAutoDeafTimers">0</b></div>
        <div class="mini-stat"><span>Cooldowns</span><b id="diagCooldowns">0</b></div>
    </div>
</div>

<div class="card" id="tokenHubCard">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <h3 style="margin:0;">💎 Token Hub & Concurrency Controller</h3>
        <button type="button" class="btn btn-inline" style="font-size:0.78em;padding:4px 10px;" onclick="clearTokenHubCache()">🧹 ล้างแคชโปรไฟล์</button>
    </div>
    <div class="mini-grid" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr));margin-bottom:10px;">
        <div class="mini-stat"><span>Active Tokens</span><b id="thActiveTokens" style="color:var(--green2);">0</b></div>
        <div class="mini-stat"><span>Voice Active</span><b id="thVoiceCount" style="color:var(--blue2);">0</b></div>
        <div class="mini-stat"><span>Quest Active</span><b id="thQuestCount" style="color:var(--yellow2);">0</b></div>
        <div class="mini-stat"><span>Quarantined</span><b id="thQuarantineCount" style="color:var(--red2);">0</b></div>
        <div class="mini-stat"><span>Cached Profiles</span><b id="thCacheCount">0</b></div>
    </div>
    <div id="thQuarantineSection" style="display:none;margin-top:10px;border-top:1px solid var(--border);padding-top:10px;">
        <div style="font-size:0.82em;font-weight:700;color:var(--red2);margin-bottom:6px;">🚨 รายการโทเคนที่ติดกักกัน (Quarantined Tokens):</div>
        <div id="thQuarantineList" style="font-size:0.82em;"></div>
    </div>
</div>

<div class="card">
    <h3>💻 บันทึกล่าสุด <span id="logCount" style="font-weight:normal;text-transform:none;letter-spacing:0;color:var(--text3);font-size:0.9em;"></span></h3>
    <div class="terminal" id="logTerminal" style="height:220px;"></div>
</div>

<div style="text-align:center;margin-bottom:30px;">
    <a class="btn btn-inline" href="/shadow">
        ⚙️ เปิดเครื่องมือขั้นสูง
    </a>
</div>
</div>


${toastScript()}
<script>
function handleAvatarError(img){
    if(!img) return;
    img.onerror=null;
    img.src='https://cdn.discordapp.com/embed/avatars/0.png';
}
function copyToken(btn){
    if(!btn||!btn.dataset.copy) return;
    navigator.clipboard.writeText(btn.dataset.copy);
    btn.textContent='✅';
    setTimeout(()=>{ btn.textContent='📋'; },1500);
}
function fmtUp(s){
    const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60),ss=s%60;
    if(d>0)return d+'d '+h+'h';
    if(h>0)return h+'h '+m+'m';
    return m+'m '+ss+'s';
}
function fmtFull(s){
    const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60),ss=s%60;
    if(d>0)return d+' วัน '+h+' ชม. '+m+' นาที';
    if(h>0)return h+' ชม. '+m+' นาที '+ss+' วิ';
    if(m>0)return m+' นาที '+ss+' วิ';
    return ss+' วินาที';
}
function esc(v){
    return String(v==null?'':v)
        .replace(/&/g,'&amp;')
        .replace(/</g,'&lt;')
        .replace(/>/g,'&gt;')
        .replace(/"/g,'&quot;')
        .replace(/'/g,'&#39;');
}
function safeId(v){
    return String(v||'').replace(/['"<>&]/g,'');
}
function accountLabel(s){
    if(s.tokenInvalid)return 'บัญชีนี้เข้าสู่ระบบไม่ได้';
    return s.accountLabel || s.accountTag || s.accountUsername || s.accountGlobalName || s.accountId || 'กำลังรอข้อมูลบัญชี';
}
function voiceLabel(s){
    const name=s.voiceName?'# '+s.voiceName:null;
    const id=s.voiceId?'<span style="font-family:monospace;">'+esc(s.voiceId)+'</span>':null;
    if(name&&id)return esc(name)+' · '+id;
    return name?esc(name):(id||'-');
}
function statusLabel(s){
    if(s.tokenInvalid)return '🚫 Token ใช้งานไม่ได้';
    if(s.state==='failed')return '⚠️ ต้องจัดการรายการนี้';
    if(s.recoveryPhase==='hibernate'||(s.hibernateUntil&&s.hibernateUntil>Date.now())){
        return '💤 พักรอกู้คืนอัตโนมัติ';
    }
    if(s.reconnecting||s.recoveryPhase==='recovering'){
        return '🔄 กำลังกู้คืน...';
    }
    const st=s.connectionStatus;
    if(st==='ready')return '🟢 เชื่อมต่ออยู่';
    if(st==='connecting'||st==='signalling')return '🟡 กำลังเชื่อมต่อ';
    if(st==='disconnected')return '🟠 หลุด';
    if(st==='destroyed')return '🔴 หยุดแล้ว';
    return s.hasConnection?'⚪ '+esc(st||'unknown'):'⚫ ไม่มี connection';
}

async function fetchStatus(){
    try{
        const r=await fetch('/api/status');
        if(!r.ok){
            document.getElementById('lastUpdate').textContent='⚠️ API Error '+r.status+' — กรุณารีเฟรชหน้า';
            document.getElementById('statusText').textContent='⚠️ ดึงข้อมูลไม่ได้';
            return;
        }

        const d=await r.json();
        const dot=document.getElementById('statusDot');
        const txt=document.getElementById('statusText');

        if(d.botOnline){
            dot.className='dot online';
            txt.textContent='🟢 บอทออนไลน์';
            txt.style.color='var(--green2)';
        }else{
            dot.className='dot offline';
            txt.textContent='🔴 บอทออฟไลน์';
            txt.style.color='var(--red2)';
        }

        document.getElementById('botTag').textContent=d.botTag?'@'+d.botTag:'';

        const banner=document.getElementById('onlineBanner');
        if(d.botOnline&&d.botOnlineSec!==null){
            banner.style.display='block';
            document.getElementById('onlineDuration').textContent=fmtFull(d.botOnlineSec);
            const sinceDate=new Date(Date.now()-(d.botOnlineSec*1000));
            document.getElementById('onlineSince').textContent='ตั้งแต่ '+sinceDate.toLocaleString('th-TH',{
                day:'2-digit',
                month:'short',
                year:'numeric',
                hour:'2-digit',
                minute:'2-digit'
            });
        }else{
            banner.style.display='none';
        }

        document.getElementById('statUptime').textContent=fmtUp(d.uptimeSec||0);
        document.getElementById('statSessions').textContent=(d.sessions||0)+'/'+(d.maxSessions||0);
        document.getElementById('statPool').textContent=d.clientPool||0;
        document.getElementById('statRam').textContent=(d.rssMB||d.ramMB||'0')+' MB';
        document.getElementById('statReconnect').textContent=d.reconnects||0;
        document.getElementById('statSuccess').textContent=d.errorCount??0;

        const diag=d.workerDiagnostics||{};
        document.getElementById('diagClientPool').textContent=diag.clientPool??d.clientPoolSize??d.clientPool??0;
        document.getElementById('diagLoginQueue').textContent=(diag.loginQueue??d.loginQueue??0)+' / '+(diag.loginQueueRunning??0);
        document.getElementById('diagRecoveryQueue').textContent=(diag.recoveryQueue??d.recoveryQueue??0)+' / '+(diag.recoveryQueueRunning??0);
        document.getElementById('diagNaturalTimers').textContent=diag.naturalTimers??d.naturalTimers??0;
        document.getElementById('diagAutoDeafTimers').textContent=diag.autoDeafTimers??d.autoDeafTimers??0;
        document.getElementById('diagCooldowns').textContent=diag.tokenLoginCooldowns??0;

        const pct=d.maxSessions>0?Math.round((d.sessions/d.maxSessions)*100):0;
        document.getElementById('sessionCount').textContent=(d.sessions||0)+' / '+(d.maxSessions||0);

        const bar=document.getElementById('sessionBar');
        bar.style.width=pct+'%';
        bar.style.background=pct>80
            ?'linear-gradient(90deg,var(--red),var(--red2))'
            :pct>50
                ?'linear-gradient(90deg,var(--yellow),var(--yellow2))'
                :'linear-gradient(90deg,var(--accent),var(--accent2))';

        const sl=document.getElementById('sessionList');

        if(d.sessionList&&d.sessionList.length>0){
            sl.innerHTML=d.sessionList.map(s=>{
                const sid=safeId(s.sessionId);
                const ms=Date.now()-(s.startedAt||Date.now());
                const uh=Math.floor(ms/3600000);
                const um=Math.floor((ms%3600000)/60000);
                const ustr=uh>0?uh+'h '+um+'m':um+'m';
                const rc=s.reconnectCount||0;
                const acc=esc(accountLabel(s));
                const avatar=s.accountAvatar||s.ownerAvatar||'https://cdn.discordapp.com/embed/avatars/0.png';
                const server=esc(s.serverName||s.serverId||'กำลังรอข้อมูลเซิร์ฟเวอร์');
                const owner=esc(s.ownerTag||s.ownerId||'-');
                const revealed=s.token||null;
                const badges=[];
                if(s.state&&s.state!=='active') badges.push(s.state);
                if(s.staleSuspected) badges.push('stale');
                if(s.ghostSuspected) badges.push('ghost suspected');
                const badgeHtml=badges.length
                    ? '<div class="session-sub">'+badges.map(b=>'<span class="session-chip" style="display:inline-block;margin:2px 4px 2px 0;padding:4px 8px;color:var(--yellow2);">'+esc(b)+'</span>').join('')+'</div>'
                    : '';

                const tokenBlock=revealed
                    ? '<div class="token-full-wrap"><span style="flex:1;">'+esc(revealed)+'</span><button type="button" class="copy-btn" aria-label="คัดลอก Token" data-copy="'+esc(revealed)+'" onclick="copyToken(this)">📋</button></div>'
                    : '<span style="color:var(--text3);">ไม่มี Token</span>';

                const recBtn=(s.connectionStatus!=='ready'||s.reconnecting)
                    ? '<button type="button" class="session-chip" style="color:var(--accent);border-color:rgba(87,242,135,0.4);" data-sid="'+sid+'" onclick="reconnectSessionFromHome(this.dataset.sid,this)">เชื่อมต่อใหม่</button>'
                    : '';

                return '<div class="session-item">'+
                    '<div class="session-head">'+
                        '<img class="session-avatar" src="'+esc(avatar)+'" alt="avatar" onerror="handleAvatarError(this)">'+
                        '<div class="session-meta">'+
                            '<div class="session-account">👤 '+acc+'</div>'+
                            '<div class="session-sub">🖥️ '+server+'</div>'+
                            '<div class="session-sub">🎙️ '+voiceLabel(s)+'</div>'+
                            '<div class="session-sub">📌 '+statusLabel(s)+' · ⏱ '+ustr+(rc>0?' · 🔄 '+rc+' ครั้ง':'')+'</div>'+
                            badgeHtml+
                            '<div class="session-sub">ผู้สั่งเริ่ม: '+owner+'</div>'+
                        '</div>'+
                    '</div>'+
                    '<div class="session-actions">'+
                        '<a class="session-chip" href="/session/'+sid+'">ดูรายละเอียด →</a>'+
                        recBtn+
                        '<button type="button" class="session-chip session-stop" data-sid="'+sid+'" onclick="stopSessionFromHome(this.dataset.sid,this)">หยุด</button>'+
                        tokenBlock+
                    '</div>'+
                '</div>';
            }).join('');
        }else{
            sl.innerHTML='<div style="color:var(--text3);text-align:center;padding:20px 0;font-size:0.85em;">ยังไม่มี session ออนอยู่</div>';
        }

        const vs=d.voiceSummary||{};
        ['connect','recover','drop','disconnect','fail'].forEach(k=>{
            const el=document.getElementById('vc_'+k);
            if(el) el.textContent=vs[k]||0;
        });

        const logs=d.recentLogs||[];
        document.getElementById('logCount').textContent='('+logs.length+' รายการ)';

        const term=document.getElementById('logTerminal');
        term.innerHTML=logs.map(l=>{
            const cls=l.type==='error'?'error':l.type==='warn'?'warn':'info';
            const time=esc(l.time||'');
            const msg=esc(l.msg||'');
            return '<div class="log-line '+cls+'">['+time+'] '+msg+'</div>';
        }).join('');

        document.getElementById('lastUpdate').textContent='อัปเดตทุก 5 วิ • '+new Date().toLocaleTimeString('th-TH');
    }catch(e){
        document.getElementById('lastUpdate').textContent='⚠️ เชื่อมต่อไม่ได้: '+e.message;
        document.getElementById('statusText').textContent='⚠️ ออฟไลน์';
    }
}

async function stopSessionFromHome(sessionId, btn){
    if(!sessionId) return;
    if(!confirm('หยุด session นี้?')) return;
    const oldText=btn?btn.textContent:'';
    if(btn){
        btn.disabled=true;
        btn.textContent='กำลังหยุด...';
    }

    try{
        const r=await fetch('/api/stop-session',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':''
            },
            body:JSON.stringify({sessionId})
        });
        const d=await r.json();
        if(d.success){
            showToast('✅ หยุด session แล้ว','ok');
            await fetchStatus();
            return;
        }
        showToast('❌ '+(d.error||'หยุดไม่สำเร็จ'),'err');
    }catch(e){
        showToast('❌ เชื่อมต่อไม่ได้','err');
    }finally{
        if(btn){
            btn.disabled=false;
            btn.textContent=oldText||'หยุด';
        }
    }
}

async function reconnectSessionFromHome(sessionId, btn){
    if(!sessionId) return;
    const oldText=btn?btn.textContent:'';
    if(btn){
        btn.disabled=true;
        btn.textContent='กำลังเชื่อมต่อ...';
    }

    try{
        const r=await fetch('/api/reconnect-session',{
            method:'POST',
            headers:{
                'Content-Type':'application/json'
            },
            body:JSON.stringify({sessionId})
        });
        const d=await r.json();
        if(d.success){
            showToast('✅ สั่งเชื่อมต่อใหม่แล้ว','ok');
            await fetchStatus();
            return;
        }
        showToast('❌ '+(d.error||'ไม่สามารถเชื่อมต่อใหม่ได้'),'err');
    }catch(e){
        showToast('❌ เกิดข้อผิดพลาด: '+e.message,'err');
    }finally{
        if(btn){
            btn.disabled=false;
            btn.textContent=oldText||'เชื่อมต่อใหม่';
        }
    }
}

async function fetchTokenHubStatus(){
    try{
        const r=await fetch('/api/token-hub/status');
        if(!r.ok) return;
        const d=await r.json();
        if(!d.success) return;
        document.getElementById('thActiveTokens').textContent=d.activeTokens||0;
        document.getElementById('thVoiceCount').textContent=d.voiceSessionsCount||0;
        document.getElementById('thQuestCount').textContent=d.questSessionsCount||0;
        document.getElementById('thQuarantineCount').textContent=d.quarantinedCount||0;
        document.getElementById('thCacheCount').textContent=d.cachedProfilesCount||0;

        const qSec=document.getElementById('thQuarantineSection');
        const qList=document.getElementById('thQuarantineList');
        if(d.quarantinedTokens&&d.quarantinedTokens.length>0){
            qSec.style.display='block';
            qList.innerHTML=d.quarantinedTokens.map(q=>{
                const h=String(q.tokenHash||'');
                const reason=String(q.reason||'Invalid');
                return '<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px dashed var(--border);">'+
                    '<div><span style="font-family:monospace;color:var(--text);">'+esc(h.slice(0,16))+'...</span>'+
                    '<span style="color:var(--text3);margin-left:8px;">('+esc(reason)+')</span></div>'+
                    '<button type="button" class="btn btn-inline" style="font-size:0.75em;padding:2px 8px;color:var(--green2);" onclick="releaseTokenQuarantine(&quot;'+h+'&quot;)">ปลดกักกัน</button>'+
                    '</div>';
            }).join('');
        }else{
            qSec.style.display='none';
            qList.innerHTML='';
        }
    }catch{}
}

async function releaseTokenQuarantine(tokenHash){
    if(!tokenHash) return;
    try{
        const r=await fetch('/api/token-hub/quarantine/release',{
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({tokenHash})
        });
        const d=await r.json();
        if(d.success){
            showToast('✅ ปลดกักกันโทเคนแล้ว','ok');
            await fetchTokenHubStatus();
        }else{
            showToast('❌ '+(d.error||'ไม่สามารถปลดกักกันได้'),'err');
        }
    }catch(e){
        showToast('❌ เกิดข้อผิดพลาด: '+e.message,'err');
    }
}

async function clearTokenHubCache(){
    try{
        const r=await fetch('/api/token-hub/cache/clear',{
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({})
        });
        const d=await r.json();
        if(d.success){
            showToast('🧹 ล้างแคชโปรไฟล์เรียบร้อย','ok');
            await fetchTokenHubStatus();
        }else{
            showToast('❌ ล้างแคชไม่สำเร็จ','err');
        }
    }catch(e){
        showToast('❌ เกิดข้อผิดพลาด: '+e.message,'err');
    }
}

fetchStatus();
fetchTokenHubStatus();
dashboardInterval(fetchStatus,5000);
dashboardInterval(fetchTokenHubStatus,5000);
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  📊  หน้า STATUS
// ════════════════════════════════════════════════════════════════════════════
function pageStatus() {
    return shell("สถานะระบบ", `
<div class="container">
<h1 class="page-title gradient-text">📊 สถานะระบบ</h1>
<p class="page-sub">ภาพรวมสถานะบอทและระบบแบบเรียลไทม์</p>
${navBar("/status")}

<div class="status-bar">
    <div class="dot" id="statusDot"></div>
    <span id="statusText" style="font-weight:700;">กำลังโหลด...</span>
    <span id="lastUpdate" style="color:var(--text3);font-size:0.8em;margin-left:auto;"></span>
</div>

<div class="grid">
    <div class="stat"><div class="val" id="sSessions" style="color:var(--green2);">--</div><div class="lbl">Session ที่ทำงาน</div></div>
    <div class="stat"><div class="val" id="sPool" style="color:var(--blue2);">--</div><div class="lbl">บัญชีในระบบ</div></div>
    <div class="stat"><div class="val" id="sRam" style="color:#e879f9;">--</div><div class="lbl">Process RAM (RSS)</div></div>
    <div class="stat"><div class="val" id="sReconnect" style="color:var(--orange);">--</div><div class="lbl">เชื่อมต่อใหม่</div></div>
    <div class="stat"><div class="val" id="sSuccess" style="color:var(--red2);">--</div><div class="lbl">ข้อผิดพลาดที่บันทึก</div></div>
    <div class="stat"><div class="val" id="sUptime" style="color:var(--yellow2);">--</div><div class="lbl">เวลาทำงาน</div></div>
</div>

<div class="card">
    <h3>🧠 รายละเอียดระบบ</h3>
    <div class="info-row"><span class="info-label">ชื่อบัญชีบอท</span><span class="info-value" id="botTag">--</span></div>
    <div class="info-row"><span class="info-label">การเชื่อมต่อบอท</span><span class="info-value" id="botOnline">--</span></div>
    <div class="info-row"><span class="info-label">เวลาที่ระบบทำงาน</span><span class="info-value" id="uptimeFull">--</span></div>
    <div class="info-row"><span class="info-label">V8 Heap ที่ใช้ / จองไว้</span><span class="info-value" id="ramTotal">--</span></div>
</div>
</div>

<script>
function fmtUp(s){
    const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60),ss=s%60;
    if(d>0)return d+'d '+h+'h';
    if(h>0)return h+'h '+m+'m';
    return m+'m '+ss+'s';
}
function fmtFull(s){
    const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60),ss=s%60;
    if(d>0)return d+' วัน '+h+' ชม. '+m+' นาที';
    if(h>0)return h+' ชม. '+m+' นาที '+ss+' วิ';
    if(m>0)return m+' นาที '+ss+' วิ';
    return ss+' วินาที';
}
async function loadStatus(){
    try{
        const r=await fetch('/api/status');
        if(!r.ok) throw new Error('status_request_failed');
        const d=await r.json();
        const dot=document.getElementById('statusDot');
        const txt=document.getElementById('statusText');

        if(d.botOnline){
            dot.className='dot online';
            txt.textContent='🟢 บอทออนไลน์';
            txt.style.color='var(--green2)';
        }else{
            dot.className='dot offline';
            txt.textContent='🔴 บอทออฟไลน์';
            txt.style.color='var(--red2)';
        }

        document.getElementById('sSessions').textContent=(d.sessions||0)+'/'+(d.maxSessions||0);
        document.getElementById('sPool').textContent=d.clientPool||0;
        document.getElementById('sRam').textContent=(d.rssMB||d.ramMB||'0')+' MB';
        document.getElementById('sReconnect').textContent=d.reconnects||0;
        document.getElementById('sSuccess').textContent=d.errorCount??0;
        document.getElementById('sUptime').textContent=fmtUp(d.uptimeSec||0);

        document.getElementById('botTag').textContent=d.botTag||'-';
        document.getElementById('botOnline').textContent=d.botOnline?'ออนไลน์':'ออฟไลน์';
        document.getElementById('uptimeFull').textContent=fmtFull(d.uptimeSec||0);
        document.getElementById('ramTotal').textContent=(d.heapUsedMB||'0')+' / '+(d.heapTotalMB||'0')+' MB';
        document.getElementById('lastUpdate').textContent=new Date().toLocaleTimeString('th-TH');
    }catch(e){
        document.getElementById('statusText').textContent='⚠️ โหลดไม่ได้';
    }
}
loadStatus();
dashboardInterval(loadStatus,5000);
</script>`);
}
// ════════════════════════════════════════════════════════════════════════════
//  ⚡  หน้า COMMANDS
// ════════════════════════════════════════════════════════════════════════════
function pageCommands(commands, disabledCommands, commandAuditLog, API_SECRET) {
    const list = commands.slashCommandsData || [];

    const rows = list.map(cmd => {
        const enabled = !disabledCommands.has(cmd.name);

        return `
<div class="cmd-row">
    <div class="cmd-name">/${escapeHtml(cmd.name)}</div>
    <div class="cmd-desc">${escapeHtml(cmd.description || "")}</div>
    <label class="toggle" title="${enabled ? "เปิดอยู่" : "ปิดอยู่"}">
        <input type="checkbox" aria-label="${enabled ? "ปิด" : "เปิด"}คำสั่ง /${escapeHtml(cmd.name)}" ${enabled ? "checked" : ""} onchange="toggleCmd('${escapeHtml(cmd.name)}', this)">
        <span class="slider"></span>
    </label>
</div>`;
    }).join("");

    const audits = (commandAuditLog || []).slice().reverse().slice(0, 40).map(a => {
        const color = a.action === "enabled" ? "var(--green2)" : "var(--red2)";
        const label = a.action === "enabled" ? "เปิด" : "ปิด";

        return `<div class="log-line info">
            <span style="color:${color};font-weight:700;">${label}</span>
            /${escapeHtml(a.commandName || "-")}
            <span style="color:var(--text3);">โดย ${escapeHtml(a.ip || "-")} • ${new Date(a.timestamp || Date.now()).toLocaleString("th-TH")}</span>
        </div>`;
    }).join("");

    return shell("จัดการคำสั่ง", `
<div class="container">
<h1 class="page-title gradient-text">⚡ จัดการคำสั่ง</h1>
<p class="page-sub">เปิดหรือปิดคำสั่ง Slash แบบเรียลไทม์</p>
${navBar("/commands")}
${toastScript()}

<div class="card">
    <h3>⚡ คำสั่ง Slash</h3>
    ${rows || `<div style="text-align:center;color:var(--text3);padding:26px;">ยังไม่มีคำสั่ง</div>`}
</div>

<div class="card">
    <h3>🧾 ประวัติการเปิด–ปิดคำสั่ง <span style="font-weight:normal;text-transform:none;color:var(--text3);font-size:0.9em;">ล่าสุด ${Math.min((commandAuditLog || []).length, 40)} รายการ</span></h3>
    <div class="terminal" style="height:260px;">${audits || `<div style="color:var(--text3);text-align:center;padding:30px;">ยังไม่มีประวัติ</div>`}</div>
</div>
</div>

<script>
const SECRET='';

async function toggleCmd(commandName, el){
    const wrap=el.closest('.toggle');
    wrap.classList.add('loading');

    try{
        const r=await fetch('/api/commands/toggle',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':SECRET
            },
            body:JSON.stringify({commandName})
        });

        const d=await r.json();

        if(d.success){
            showToast((d.enabled?'✅ เปิด ':'❌ ปิด ')+'/'+commandName,'ok');
            setTimeout(()=>location.reload(),700);
        }else{
            el.checked=!el.checked;
            showToast('❌ '+(d.error||'Unknown'),'err');
        }
    }catch(e){
        el.checked=!el.checked;
        showToast('❌ เชื่อมต่อไม่ได้','err');
    }finally{
        wrap.classList.remove('loading');
    }
}
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  🌐  หน้า ALL GUILDS
// ════════════════════════════════════════════════════════════════════════════
function pageApproved(guildList, client, API_SECRET) {
    const rows = (guildList || []).map(g => {
        const guild = client.guilds.cache.get(g.guildId || g.id) || g;
        const name = guild.name || g.guildName || "ไม่พบชื่อเซิร์ฟเวอร์";
        const members = guild.memberCount ?? g.memberCount ?? "-";
        const guildId = g.guildId || g.id || "";
        let joined = "-";
        const joinedRaw = g.joinedAt || guild.joinedTimestamp;
        if (joinedRaw) {
            joined = new Date(joinedRaw).toLocaleString("th-TH");
        }

        return `
<tr>
    <td>
        <div style="font-weight:700;color:var(--text);">${escapeHtml(name)}</div>
        <div style="font-family:monospace;color:var(--text3);font-size:0.75em;">${escapeHtml(guildId)}</div>
    </td>
    <td style="color:var(--text3);">${members}</td>
    <td style="color:var(--text3);">${joined}</td>
    <td>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-warning btn-sm" onclick="kickGuild('${escapeHtml(guildId)}')">นำบอทออก</button>
        </div>
    </td>
</tr>`;
    }).join("");

    return shell("เซิร์ฟเวอร์ทั้งหมด", `
<div class="container-lg">
<h1 class="page-title gradient-text">🌐 เซิร์ฟเวอร์ทั้งหมด</h1>
<p class="page-sub">รายชื่อเซิร์ฟเวอร์ทั้งหมดที่บอทอาศัยอยู่ พร้อมคำสั่งนำบอทออก</p>
${navBar("/approved")}
${toastScript()}

<div class="card" style="padding:0;overflow:hidden;">
    <div class="table-scroll">
    <table>
        <thead>
            <tr>
                <th>เซิร์ฟเวอร์</th>
                <th>สมาชิก</th>
                <th>เข้าร่วมเมื่อ</th>
                <th>จัดการ</th>
            </tr>
        </thead>
        <tbody>
            ${rows || `<tr><td colspan="4" style="text-align:center;color:var(--text3);padding:40px;font-size:0.85em;">ยังไม่มีเซิร์ฟเวอร์</td></tr>`}
        </tbody>
    </table>
    </div>
</div>
</div>

<script>
const SECRET='';

async function kickGuild(guildId){
    if(!confirm('นำบอทออกจากเซิร์ฟเวอร์ '+guildId+' หรือไม่? Session ของเซิร์ฟเวอร์นี้จะหยุดทำงาน')) return;

    try{
        const r=await fetch('/api/approved/kick',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':SECRET
            },
            body:JSON.stringify({guildId})
        });

        const d=await r.json();

        if(d.partialSuccess){
            showToast('⚠️ '+(d.warning||'นำบอทออกแล้ว แต่มีบาง Session ที่หยุดไม่สำเร็จ'),'warn');
            setTimeout(()=>location.reload(),1200);
        }else if(d.success){
            showToast('✅ นำบอทออกแล้ว','ok');
            setTimeout(()=>location.reload(),1000);
        }else{
            showToast('❌ '+(d.error||'Unknown'),'err');
        }
    }catch(e){
        showToast('❌ เชื่อมต่อไม่ได้','err');
    }
}
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  📜  หน้า LOGS
// ════════════════════════════════════════════════════════════════════════════
function pageLogs(webLogs, MAX_LOGS) {
    const logClasses = { error: "error", warn: "warn" };
    const logsHtml = webLogs.slice().reverse().map(l => {
        const cls = logClasses[l.type] || "info";
        return `<div class="log-line ${cls}">[${escapeHtml(l.time || "")}] ${escapeHtml(l.msg || "")}</div>`;
    }).join("");

    return shell("บันทึกระบบ", `
<div class="container-lg">
<h1 class="page-title gradient-text">📜 บันทึกระบบ</h1>
<p class="page-sub"><span id="log-count">${webLogs.length}</span> / ${MAX_LOGS} รายการ — <span style="color:var(--green2);">● info</span> <span style="color:var(--yellow2);">● warn</span> <span style="color:var(--red2);">● error</span> <span id="log-live" style="color:var(--accent3);margin-left:8px;">● live</span></p>
${navBar("/logs")}
<div class="terminal" id="term" style="height:72vh;">${logsHtml}</div>
</div>
<script>
(function(){
    const term=document.getElementById('term'),countEl=document.getElementById('log-count'),liveEl=document.getElementById('log-live');
    term.scrollTop=term.scrollHeight;
    function render(items){
        if(!Array.isArray(items)) return;
        const nearBottom=term.scrollHeight-term.scrollTop-term.clientHeight<80;
        const clsMap={info:'info',ok:'ok',warn:'warn',error:'error'};
        const frag=document.createDocumentFragment();
        items.slice().reverse().forEach(function(l){
            const d=document.createElement('div');
            d.className='log-line '+(clsMap[l.type]||'info');
            d.textContent='['+(l.time||'')+'] '+(l.msg||'');
            frag.appendChild(d);
        });
        term.replaceChildren(frag);
        countEl.textContent=String(items.length);
        if(nearBottom) term.scrollTop=term.scrollHeight;
    }
    async function poll(){try{const r=await fetch('/api/logs');if(r.ok) render(await r.json());}catch{}}
    if(typeof EventSource!=='undefined'){
        const es=new EventSource('/api/events');
        es.addEventListener('snapshot',function(ev){try{const p=JSON.parse(ev.data);if(p&&Array.isArray(p.logs)) render(p.logs);}catch{}});
        es.onerror=function(){liveEl.textContent='● polling';es.close();dashboardInterval(poll,10000);};
        window.addEventListener('beforeunload',function(){es.close();});
    }else{dashboardInterval(poll,10000);}
})();
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  🔊  หน้า VOICE LOG
// ════════════════════════════════════════════════════════════════════════════
function pageVoiceLogs(logs) {
    const colorMap = {
        connect:"var(--green2)",
        recover:"var(--blue2)",
        drop:"var(--yellow2)",
        disconnect:"var(--orange)",
        fail:"var(--red2)"
    };

    const iconMap = {
        connect:"🟢",
        recover:"💖",
        drop:"⚡",
        disconnect:"⚠️",
        fail:"💔"
    };

    const labelMap = {
        connect:"เชื่อมต่อ",
        recover:"กู้คืน",
        drop:"หลุด (ด่วน)",
        disconnect:"หลุด",
        fail:"ล้มเหลว"
    };

    const summary = {
        connect:0,
        recover:0,
        drop:0,
        disconnect:0,
        fail:0
    };

    (logs || []).forEach(e => {
        if (summary[e.type] !== undefined) summary[e.type]++;
    });

    const rows = !logs || logs.length === 0
        ? `<tr><td colspan="6" style="text-align:center;padding:28px;color:var(--text3);">ยังไม่มี Event — บอทยังไม่ได้เชื่อมต่อ Voice</td></tr>`
        : logs.map(e => `<tr>
            <td style="color:var(--text3);white-space:nowrap;font-size:0.8em;">${new Date(e.ts || Date.now()).toLocaleTimeString("th-TH",{hour12:false})}</td>
            <td style="color:${colorMap[e.type] || "var(--text2)"};font-weight:700;">${iconMap[e.type] || "❓"} ${labelMap[e.type] || escapeHtml(e.type || "-")}</td>
            <td style="color:var(--text2);font-size:0.8em;">${escapeHtml(e.account || "-")}</td>
            <td style="color:var(--text2);font-size:0.8em;">${escapeHtml(e.guild || "-")}</td>
            <td style="color:var(--text2);font-size:0.8em;">${escapeHtml(e.voice || "-")}</td>
            <td style="color:var(--text3);font-size:0.8em;">${escapeHtml(e.detail || "-")}</td>
        </tr>`).join("");

    return shell("บันทึกการเชื่อมต่อเสียง", `
<div class="container-lg">
<h1 class="page-title gradient-text">🔊 บันทึกการเชื่อมต่อเสียง</h1>
<p class="page-sub">อัปเดตเรียลไทม์ — เก็บ <span id="v-count">${(logs || []).length}</span>/200 events ล่าสุด</p>
${navBar("/logs/voice")}

<div class="voice-row" style="margin-bottom:18px;">
    <div class="voice-box"><div class="vval" id="v-connect" style="color:var(--green2);">${summary.connect}</div><div class="vlbl">🟢 เชื่อมต่อ</div></div>
    <div class="voice-box"><div class="vval" id="v-recover" style="color:var(--blue2);">${summary.recover}</div><div class="vlbl">💖 กู้คืน</div></div>
    <div class="voice-box"><div class="vval" id="v-drop" style="color:var(--yellow2);">${summary.drop}</div><div class="vlbl">⚡ หลุด (ด่วน)</div></div>
    <div class="voice-box"><div class="vval" id="v-disconnect" style="color:var(--orange);">${summary.disconnect}</div><div class="vlbl">⚠️ หลุด</div></div>
    <div class="voice-box"><div class="vval" id="v-fail" style="color:var(--red2);">${summary.fail}</div><div class="vlbl">💔 ล้มเหลว</div></div>
</div>

<div class="card" style="padding:0;overflow:hidden;">
    <div class="table-scroll">
    <table>
        <thead>
            <tr>
                <th>เวลา</th>
                <th>สถานะ</th>
                <th>บัญชี</th>
                <th>เซิร์ฟเวอร์</th>
                <th>ช่องเสียง</th>
                <th>รายละเอียด</th>
            </tr>
        </thead>
        <tbody id="v-rows">${rows}</tbody>
    </table>
    </div>
</div>
</div>
<script>
(function(){
    const tbody=document.getElementById('v-rows'),countEl=document.getElementById('v-count');
    const cMap={connect:'var(--green2)',recover:'var(--blue2)',drop:'var(--yellow2)',disconnect:'var(--orange)',fail:'var(--red2)'};
    const iMap={connect:'🟢',recover:'💖',drop:'⚡',disconnect:'⚠️',fail:'💔'};
    const lMap={connect:'เชื่อมต่อ',recover:'กู้คืน',drop:'หลุด (ด่วน)',disconnect:'หลุด',fail:'ล้มเหลว'};
    function render(items){
        if(!Array.isArray(items)) return;
        const s={connect:0,recover:0,drop:0,disconnect:0,fail:0};
        const frag=document.createDocumentFragment();
        if(items.length===0){
            const tr=document.createElement('tr'),td=document.createElement('td');
            td.colSpan=6;td.style.cssText='text-align:center;padding:28px;color:var(--text3);';
            td.textContent='ยังไม่มี Event — บอทยังไม่ได้เชื่อมต่อ Voice';tr.appendChild(td);frag.appendChild(tr);
        }else{
            items.forEach(function(e){
                if(s[e.type]!==undefined) s[e.type]++;
                const tr=document.createElement('tr');
                const cells=[
                    new Date(e.ts||Date.now()).toLocaleTimeString('th-TH',{hour12:false}),
                    (iMap[e.type]||'❓')+' '+(lMap[e.type]||e.type||'-'),
                    e.account||'-',e.guild||'-',e.voice||'-',e.detail||'-'
                ];
                cells.forEach(function(val,idx){
                    const td=document.createElement('td');
                    if(idx===0) td.style.cssText='color:var(--text3);white-space:nowrap;font-size:0.8em;';
                    else if(idx===1){td.style.cssText='font-weight:700;';td.style.color=cMap[e.type]||'var(--text2)';}
                    else td.style.cssText=(idx===5?'color:var(--text3);':'color:var(--text2);')+'font-size:0.8em;';
                    td.textContent=val;tr.appendChild(td);
                });
                frag.appendChild(tr);
            });
        }
        tbody.replaceChildren(frag);countEl.textContent=String(items.length);
        Object.keys(s).forEach(function(k){const el=document.getElementById('v-'+k);if(el) el.textContent=String(s[k]);});
    }
    async function poll(){try{const r=await fetch('/api/logs/voice');if(r.ok){const j=await r.json();if(j&&Array.isArray(j.logs)) render(j.logs);}}catch{}}
    if(typeof EventSource!=='undefined'){
        const es=new EventSource('/api/events');
        es.addEventListener('snapshot',function(ev){try{const p=JSON.parse(ev.data);if(p&&Array.isArray(p.voiceLogs)) render(p.voiceLogs);}catch{}});
        es.onerror=function(){es.close();dashboardInterval(poll,15000);};
        window.addEventListener('beforeunload',function(){es.close();});
    }else{dashboardInterval(poll,15000);}
})();
</script>`);
}
// ════════════════════════════════════════════════════════════════════════════
//  🖥️  SESSION DETAIL PAGE
// ════════════════════════════════════════════════════════════════════════════
function pageSessionDetail() {
    return shell("Session Detail", `
<div class="container">
<div style="display:flex;gap:8px;margin-bottom:16px;align-items:center;">
    <a href="/" style="background:var(--bg2);color:var(--accent3);padding:7px 14px;border-radius:10px;text-decoration:none;font-size:0.8em;border:1px solid var(--border);">← หน้าหลัก</a>
    <span style="color:var(--text3);font-size:0.8em;">Session Detail</span>
</div>

<div id="notFound" style="display:none;text-align:center;padding:60px 20px;">
    <div style="font-size:3em;margin-bottom:12px;">❌</div>
    <h2 style="color:var(--red2);margin-bottom:8px;">ไม่พบ Session นี้</h2>
    <p style="color:var(--text3);font-size:0.85em;margin-bottom:16px;">Session อาจหยุดทำงานแล้ว หรือ ID ไม่ถูกต้อง</p>
    <a href="/" style="color:var(--accent3);">← กลับหน้าหลัก</a>
</div>

<div id="pageContent">
    <h1 id="pageTitle" class="page-title gradient-text" style="text-align:left;font-size:1.2em;">⏳ กำลังโหลด...</h1>
    <p id="pageSubtitle" class="page-sub" style="text-align:left;"></p>

    <div class="status-bar">
        <div class="dot" id="sDot"></div>
        <span id="sTxt" style="font-weight:700;">กำลังตรวจสอบ...</span>
        <span id="uptimeLive" style="color:var(--yellow2);font-size:0.82em;margin-left:auto;"></span>
    </div>

    <div class="detail-grid">
        <div class="card">
            <h3>👤 บัญชีที่ออน</h3>
            <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px;">
                <img id="iAccountAvatar" src="https://cdn.discordapp.com/embed/avatars/0.png" style="width:54px;height:54px;border-radius:50%;border:1px solid var(--border2);object-fit:cover;" onerror="this.src='https://cdn.discordapp.com/embed/avatars/0.png'">
                <div style="min-width:0;">
                    <div id="iAccountName" style="font-weight:900;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">--</div>
                    <div id="iAccountId" style="font-family:monospace;color:var(--text3);font-size:0.78em;margin-top:3px;">--</div>
                </div>
            </div>
            <div class="info-row"><span class="info-label">ผู้สั่งเริ่ม</span><span class="info-value" id="iOwner">--</span></div>
        </div>

        <div class="card">
            <h3>📋 ข้อมูล Session</h3>
            <div class="info-row"><span class="info-label">เซิร์ฟเวอร์</span><span class="info-value" id="iServer">--</span></div>
            <div class="info-row"><span class="info-label">ช่องเสียง</span><span class="info-value" id="iVoice">--</span></div>
            <div class="info-row"><span class="info-label">เริ่มออนเมื่อ</span><span class="info-value" id="iStarted">--</span></div>
            <div class="info-row"><span class="info-label">ใช้งานล่าสุด</span><span class="info-value" id="iActivity">--</span></div>
            <div class="info-row"><span class="info-label">Session ID</span><span class="info-value" id="iSid" style="font-family:monospace;font-size:0.72em;color:var(--text3);">--</span></div>
        </div>
    </div>

    <div class="detail-grid">
        <div class="card">
            <h3>📊 สถิติ</h3>
            <div style="text-align:center;padding:12px 0;">
                <div id="sUptime" style="font-size:2em;font-weight:900;color:var(--yellow2);">--</div>
                <div style="font-size:0.65em;color:var(--text3);margin-top:4px;text-transform:uppercase;letter-spacing:.5px;">⏱ เวลาออนทั้งหมด</div>
            </div>
            <div style="border-top:1px solid var(--border);margin:10px 0;"></div>
            <div class="info-row"><span class="info-label">🔄 Reconnect</span><span class="info-value" id="sReconnect" style="color:var(--orange);">--</span></div>
            <div class="info-row"><span class="info-label">สถานะ</span><span class="info-value" id="sStatus">--</span></div>
            <div class="info-row"><span class="info-label">🔑 Token Health</span><span class="info-value" id="sTokenHealth">--</span></div>
        </div>

        <div class="card">
            <h3>🔑 Token</h3>
            <div id="tokenDisplay">
                <span style="color:var(--text3);">กำลังโหลด Token...</span>
            </div>
            <div id="revealHint" style="font-size:0.72em;color:var(--text3);margin-top:8px;line-height:1.5;">
                Token แสดงตรงจาก Session หลังผ่านการล็อกอิน Dashboard
            </div>
            <div class="reveal-bar" id="revealBarDetail"></div>
        </div>
    </div>

    <div class="card">
        <h3>📡 ประวัติการเชื่อมต่อ <span id="logCount" style="font-weight:normal;text-transform:none;letter-spacing:0;color:var(--text3);font-size:0.9em;"></span></h3>
        <div id="logTableWrap"><p style="color:var(--text3);font-size:0.82em;text-align:center;padding:20px 0;">ยังไม่มีประวัติ</p></div>
    </div>

    <div style="background:rgba(127,29,29,.15);border:1px solid rgba(239,68,68,.25);border-radius:16px;padding:20px;text-align:center;margin-bottom:20px;">
        <h3 style="color:var(--red2);margin-bottom:8px;">🛑 หยุด Session นี้</h3>
        <p style="color:var(--text3);font-size:0.8em;margin-bottom:14px;line-height:1.6;">เมื่อหยุดแล้ว บัญชีจะออกจากช่องเสียงทันที<br>DM จะส่งตามโหมดแจ้งเตือนที่ตั้งไว้</p>
        <button type="button" class="btn btn-primary" id="btnReconnect" onclick="reconnectSession()" style="width:auto;padding:11px 28px;margin-right:10px;">🔄 เชื่อมต่อใหม่</button>
        <button type="button" class="btn btn-danger" id="btnStop" onclick="openStopModal()" style="width:auto;padding:11px 28px;">🛑 หยุด Session นี้</button>
    </div>
</div>
</div>


<div class="modal" id="stopModal" role="alertdialog" aria-modal="true" aria-labelledby="stopModalTitle" onclick="if(event.target===this)closeStopModal()">
<div class="modal-box">
    <button type="button" class="modal-close" aria-label="ปิดหน้าต่าง" onclick="closeStopModal()">✕</button>
    <div style="font-size:1.8em;margin-bottom:8px;">🛑</div>
    <h3 id="stopModalTitle" style="color:var(--red2);margin-bottom:6px;font-size:1em;">ยืนยันการหยุด Session</h3>
    <p style="color:var(--text3);font-size:0.78em;margin-bottom:16px;">การหยุดนี้จะทำให้บัญชีออกจากช่องเสียงทันที</p>
    <button type="button" onclick="stopSession()" class="btn btn-danger" id="confirmStopBtn">ยืนยันหยุด</button>
</div>
</div>

${toastScript()}
<script>
const rawSessionId=decodeURIComponent(location.pathname.split('/').pop()||'');
const SESSION_ID=/^vc_[A-Za-z0-9_-]{1,80}$/.test(rawSessionId)?rawSessionId:'';
let sessionData=null;

function esc(v){
    return String(v==null?'':v)
        .replace(/&/g,'&amp;')
        .replace(/</g,'&lt;')
        .replace(/>/g,'&gt;')
        .replace(/"/g,'&quot;')
        .replace(/'/g,'&#39;');
}
function fmtUp(ms){
    const s=Math.max(0,Math.floor(ms/1000));
    const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60),ss=s%60;
    if(d>0)return d+' วัน '+h+' ชม.';
    if(h>0)return h+' ชม. '+m+' นาที';
    if(m>0)return m+' นาที '+ss+' วิ';
    return ss+' วิ';
}
function accountLabel(s){
    if(s.tokenInvalid)return 'บัญชีนี้เข้าสู่ระบบไม่ได้';
    return s.accountLabel || s.accountTag || s.accountUsername || s.accountGlobalName || s.accountId || 'กำลังรอข้อมูลบัญชี';
}
function voiceLabel(s){
    const name=s.voiceName?'# '+s.voiceName:null;
    const id=s.voiceId?String(s.voiceId):null;
    if(name&&id)return name+' / '+id;
    return name||id||'-';
}
function statusLabel(s){
    if(s.tokenInvalid)return '🚫 Token ใช้งานไม่ได้';
    if(s.state==='failed')return '⚠️ ต้องจัดการรายการนี้';
    if(s.recoveryPhase==='hibernate'||(s.hibernateUntil&&s.hibernateUntil>Date.now())){
        return '💤 พักรอกู้คืนอัตโนมัติ';
    }
    if(s.reconnecting||s.recoveryPhase==='recovering'){
        return '🔄 กำลังกู้คืน...';
    }
    const st=s.connectionStatus;
    if(st==='ready')return '🟢 เชื่อมต่ออยู่';
    if(st==='connecting'||st==='signalling')return '🟡 กำลังเชื่อมต่อ';
    if(st==='disconnected')return '🟠 หลุด';
    if(st==='destroyed')return '🔴 หยุดแล้ว';
    return s.hasConnection?'⚪ '+(st||'unknown'):'⚫ ไม่มี connection';
}
function updateUptime(){
    if(!sessionData||!sessionData.startedAt)return;
    const up=fmtUp(Date.now()-sessionData.startedAt);
    document.getElementById('uptimeLive').textContent='ออนมา '+up;
    document.getElementById('sUptime').textContent=up;
}
function copyToken(btn){
    if(!btn||!btn.dataset.copy) return;
    navigator.clipboard.writeText(btn.dataset.copy);
    btn.textContent='✅';
    setTimeout(()=>{ btn.textContent='📋'; },1500);
}
function showTokenBlock(token){
    const box=document.getElementById('tokenDisplay');
    if(!token){
        box.textContent='ไม่มี Token ที่แสดงได้สำหรับ Session นี้';
        return;
    }
    const safe=esc(token);
    box.innerHTML='<div class="token-full-wrap"><span style="flex:1;">'+safe+'</span><button type="button" class="copy-btn" aria-label="คัดลอก Token" data-copy="'+safe+'" onclick="copyToken(this)">📋</button></div>';
}
async function loadSession(){
    if(!SESSION_ID){
        document.getElementById('notFound').style.display='block';
        document.getElementById('pageContent').style.display='none';
        return;
    }

    try{
        const r=await fetch('/api/session/'+encodeURIComponent(SESSION_ID));
        const d=await r.json();

        if(!r.ok || d.success===false || !d.session){
            document.getElementById('notFound').style.display='block';
            document.getElementById('pageContent').style.display='none';
            return;
        }

        const s=d.session || d;
        sessionData=s;
        showTokenBlock(s.token || "");

        document.getElementById('pageTitle').textContent='🖥️ '+(s.serverName||s.serverId||'Session Detail');
        document.getElementById('pageSubtitle').textContent='Session: '+(s.shortId||s.sessionId||SESSION_ID);

        const dot=document.getElementById('sDot');
        const txt=document.getElementById('sTxt');

        if(s.connectionStatus==='ready'){
            dot.className='dot online';
            txt.textContent='🟢 กำลังออนช่องเสียง';
            txt.style.color='var(--green2)';
        }else if(s.connectionStatus==='disconnected'||s.connectionStatus==='destroyed'){
            dot.className='dot offline';
            txt.textContent=statusLabel(s);
            txt.style.color='var(--red2)';
        }else{
            dot.className='dot yellow';
            txt.textContent=statusLabel(s);
            txt.style.color='var(--yellow2)';
        }

        document.getElementById('iAccountAvatar').src=s.accountAvatar||s.ownerAvatar||'https://cdn.discordapp.com/embed/avatars/0.png';
        document.getElementById('iAccountName').textContent=accountLabel(s);
        document.getElementById('iAccountId').textContent=s.accountId||'-';

        document.getElementById('iServer').textContent=s.serverName||s.serverId||'-';
        document.getElementById('iVoice').textContent=voiceLabel(s);
        document.getElementById('iOwner').textContent=s.ownerTag||s.ownerId||'-';
        document.getElementById('iStarted').textContent=s.startedAt?new Date(s.startedAt).toLocaleString('th-TH'):'-';
        document.getElementById('iActivity').textContent=s.lastActivity?new Date(s.lastActivity).toLocaleString('th-TH'):'-';
        document.getElementById('iSid').textContent=s.sessionId||SESSION_ID;

        document.getElementById('sReconnect').textContent=(s.reconnectCount||0)+' ครั้ง';
        document.getElementById('sStatus').textContent=statusLabel(s);
        document.getElementById('sTokenHealth').textContent=s.tokenInvalid?'🚫 Token ใช้งานไม่ได้':'✅ ปกติ';

        updateUptime();

        const logs=d.voiceLogs||[];
        document.getElementById('logCount').textContent='('+logs.length+' รายการ)';

        const wrap=document.getElementById('logTableWrap');
        if(logs.length){
            wrap.innerHTML='<div class="table-scroll"><table><thead><tr><th>เวลา</th><th>สถานะ</th><th>รายละเอียด</th></tr></thead><tbody>'+
                logs.map(l=>{
                    const cls=l.type==='fail'?'var(--red2)':l.type==='drop'?'var(--yellow2)':l.type==='recover'?'var(--blue2)':'var(--green2)';
                    return '<tr>'+
                        '<td style="color:var(--text3);white-space:nowrap;">'+new Date(l.ts||Date.now()).toLocaleTimeString('th-TH',{hour12:false})+'</td>'+
                        '<td style="font-weight:700;color:'+cls+';">'+esc(l.type||'-')+'</td>'+
                        '<td style="color:var(--text2);">'+esc(l.detail||'-')+'</td>'+
                    '</tr>';
                }).join('')+
            '</tbody></table></div>';
        }else{
            wrap.innerHTML='<p style="color:var(--text3);font-size:0.82em;text-align:center;padding:20px 0;">ยังไม่มีประวัติ</p>';
        }
    }catch(e){
        showToast('❌ โหลด session ไม่ได้: '+e.message,'err');
    }
}

function openStopModal(){
    document.getElementById('stopModal').style.display='flex';
}
function closeStopModal(){
    document.getElementById('stopModal').style.display='none';
}
async function stopSession(){
    const btn=document.getElementById('confirmStopBtn');
    btn.disabled=true;
    btn.textContent='⏳ กำลังหยุด...';

    try{
        const r=await fetch('/api/stop-session',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':''
            },
            body:JSON.stringify({sessionId:SESSION_ID})
        });

        const d=await r.json();

        if(d.success){
            showToast('✅ หยุด session แล้ว','ok');
            setTimeout(()=>location.href='/',900);
        }else{
            showToast('❌ '+(d.error||'Unknown'),'err');
            btn.disabled=false;
            btn.textContent='ยืนยันหยุด';
        }
    }catch(e){
        showToast('❌ เชื่อมต่อไม่ได้','err');
        btn.disabled=false;
        btn.textContent='ยืนยันหยุด';
    }
}

async function reconnectSession(){
    const btn=document.getElementById('btnReconnect');
    if(btn){
        btn.disabled=true;
        btn.textContent='⏳ กำลังเชื่อมต่อใหม่...';
    }
    try{
        const r=await fetch('/api/reconnect-session',{
            method:'POST',
            headers:{
                'Content-Type':'application/json'
            },
            body:JSON.stringify({sessionId:SESSION_ID})
        });
        const d=await r.json();
        if(d.success){
            showToast('✅ สั่งเชื่อมต่อใหม่แล้ว','ok');
            setTimeout(loadSession, 1200);
        }else{
            showToast('❌ '+(d.error||'ไม่สามารถเชื่อมต่อใหม่ได้'),'err');
        }
    }catch(e){
        showToast('❌ เชื่อมต่อไม่ได้: '+e.message,'err');
    }finally{
        if(btn){
            btn.disabled=false;
            btn.textContent='🔄 เชื่อมต่อใหม่';
        }
    }
}

loadSession();
dashboardInterval(updateUptime,1000);
dashboardInterval(loadSession,10000);
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  📖  DOCS PAGE
// ════════════════════════════════════════════════════════════════════════════
function pageDocs() {
    const sections = [
        {
            id:"voice",
            icon:"🔊",
            title:"Voice System",
            desc:"ระบบออนช่องเสียงหลายบัญชี หลายเซิร์ฟเวอร์ พร้อมระบบกู้คืน",
            items:[
                ["🎧 Multi-session", "1 token สามารถออนได้หลายเซิร์ฟเวอร์พร้อมกัน และหลาย token สามารถอยู่เซิร์ฟเวอร์/ช่องเดียวกันได้โดยไม่ชนกัน"],
                ["👤 Account Metadata", "Dashboard แสดงชื่อบัญชีที่ออน, User ID, avatar, server, voice channel"],
                ["🧠 Client Pool", "ใช้ tokenHash เป็น key เพื่อ reuse client เดิมโดยไม่ล็อก token ไว้กับ guild เดียว"],
                ["💖 Auto Recovery", "ตรวจ connection ที่หลุดและกู้คืนตาม cooldown/urgent recovery"],
                ["🎭 Natural Blink", "เปิด/ปิดไมค์และหูชั่วคราวตามกำหนด ไม่มีระบบ leave/rejoin รายชั่วโมง"],
                ["🔇 Auto Deaf", "เปิดหูชั่วคราวแล้วปิดกลับ ตั้งค่าได้จาก Dashboard"],
                ["🔑 Token Privacy", "ไม่โชว์ท้าย Token บน list/status แล้ว ต้องกดดู Token และใส่ PIN เท่านั้น"]
            ]
        },
        {
            id:"dashboard",
            icon:"🖥️",
            title:"Dashboard",
            desc:"หน้าควบคุมระบบผ่านเว็บ",
            items:[
                ["🏠 หน้าหลัก", "สถิติ real-time, session list, voice summary, live logs"],
                ["📊 /status", "ภาพรวมสถานะบอท, uptime, RAM, success rate"],
                ["⚙️ /settings", "ตั้งค่า presence, rotate, natural, auto deaf, general config"],
                ["⚡ /commands", "เปิด/ปิด slash commands แบบ realtime"],
                ["🌐 /approved", "รายชื่อเซิร์ฟเวอร์ทั้งหมด และสั่งนำบอทออก"],
                ["🔊 /logs/voice", "ประวัติ voice event"],
                ["🖥️ /session/:id", "ดูรายละเอียด session, ดู Token แบบ PIN protected, สั่งหยุดได้"]
            ]
        },
        {
            id:"security",
            icon:"🛡️",
            title:"Security / Privacy",
            desc:"แนวทางความปลอดภัยของระบบ",
            items:[
                ["🔐 PIN Protected", "การดู Token ต้องผ่าน PIN และมี lockout"],
                ["🚫 No tokenTail in UI", "หน้า list/status/detail ไม่โชว์ท้าย Token โดย default"],
                ["📡 Alert Webhook", "แจ้งเตือน intrusion / session abnormal ผ่าน webhook"],
                ["⛔ Rate Limit", "จำกัดคำขอ API เพื่อลด abuse"],
                ["🧹 Cleanup", "ลบ session idle อัตโนมัติและเคลียร์ state เมื่อหยุด"]
            ]
        },
        {
            id:"faq",
            icon:"❓",
            title:"FAQ",
            desc:"คำถามที่พบบ่อย",
            items:[
                ["บอทไม่เข้าห้องเสียง", "ตรวจ token, guild id, voice id, สิทธิ์เข้าห้องเสียง และบอทอยู่ในเซิร์ฟเวอร์นั้นไหม"],
                ["ขึ้นว่าบัญชีนี้ออนในเซิร์ฟเวอร์นี้แล้ว", "token เดิมมี session อยู่ใน guild เดิม ให้หยุด session เดิมก่อนย้ายช่อง"],
                ["หยุดแล้วแต่ยังขึ้น active", "ตรวจ session state ใน Dashboard และ restart worker ถ้า state ค้าง"],
                ["ดู Token ได้ที่ไหน", "Token แสดงตรงใน Dashboard หลังล็อกอิน"]
            ]
        }
    ];

    const sectionsHtml = sections.map(sec => `
<div class="docs-section" id="sec-${sec.id}">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
        <span style="font-size:1.4em;">${sec.icon}</span>
        <div>
            <div style="font-size:0.95em;font-weight:700;color:var(--accent3);">${sec.title}</div>
            <div style="font-size:0.75em;color:var(--text3);">${sec.desc}</div>
        </div>
    </div>
    <div style="display:grid;gap:8px;">
        ${sec.items.map(([title, desc]) => `
        <div class="docs-cmd">
            <div class="docs-cmd-name">${escapeHtml(title)}</div>
            <div class="docs-cmd-desc">${escapeHtml(desc)}</div>
        </div>`).join("")}
    </div>
</div>
<div style="border-bottom:1px solid var(--border);margin-bottom:24px;"></div>`).join("");

    return shell("คู่มือการใช้งาน", `
<div class="container">
<h1 class="page-title gradient-text">📖 คู่มือการใช้งาน</h1>
<p class="page-sub">Phomueangtai Enterprise — อธิบายระบบหลักและจุดที่ควรรู้</p>
${navBar("/docs")}

<div class="card" style="margin-bottom:16px;">
    <h3>🗂️ หมวดหมู่</h3>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${sections.map(s => `<a href="#sec-${s.id}" style="background:var(--bg2);color:var(--text2);padding:6px 12px;border-radius:8px;text-decoration:none;font-size:0.78em;border:1px solid var(--border);">${s.icon} ${s.title}</a>`).join("")}
    </div>
</div>

${sectionsHtml}
</div>`);
}
// ════════════════════════════════════════════════════════════════════════════
//  ⚙️  หน้า SETTINGS
// ════════════════════════════════════════════════════════════════════════════
function selectedAttr(actual, expected) {
    return actual === expected ? "selected" : "";
}

function normalizeVoiceDmMode(value) {
    return ["important_only", "all", "off"].includes(value) ? value : "important_only";
}

function normalizeRotateMessages(value) {
    return Array.isArray(value) ? value : [];
}

function renderRotateMessageRows(messages) {
    if (!messages.length) return `<div class="ri-empty" id="ri-empty">ยังไม่มีข้อความ</div>`;
    return messages.map((message, index) => `
        <div class="ri" id="ri-${index}">
            <input value="${escapeHtml(message)}" maxlength="128">
            <button type="button" class="btn btn-danger btn-sm" onclick="removeRotate(${index})">ลบ</button>
        </div>`).join("");
}

function buildPresencePageView(settings, config, client) {
    const presenceState = presenceManager.getState();
    const botStatus = presenceState.currentStatus || settings.botStatus || config.bot_presence?.status || "online";
    const botPlatform = presenceState.currentPlatform || settings.botPlatform || "desktop";
    const botNote = escapeHtml(settings.botNote ?? "");
    const statusColors = {
        online: "#4ade80",
        idle: "#fbbf24",
        dnd: "#f87171",
        invisible: "transparent"
    };
    return {
        botStatus,
        botPlatform,
        botActivity: escapeHtml(settings.botActivity ?? config.bot_presence?.activityText ?? "ระบบออนช่องเสียง"),
        botNote,
        previewNote: botNote || "ไม่มี note",
        actType: settings.botActivityType || "WATCHING",
        botName: escapeHtml(client?.user?.username || "Bot"),
        statusColor: statusColors[botStatus] || statusColors.online,
        presenceState
    };
}

function buildSettingsPageView(settings, config, client) {
    const presence = buildPresencePageView(settings, config, client);
    return {
        maxSessions: settings.maxSessions ?? config.limits.maxSessions,
        rateLimitReq: settings.rateLimitRequests ?? config.limits.rateLimitRequests,
        antiRaid: settings.antiRaidEnabled ?? true,
        idleHrs: settings.idleTimeoutHrs ?? 24,
        voiceDmMode: normalizeVoiceDmMode(settings.voiceDmMode),
        ...presence,
        rotateEn: settings.rotateEnabled ?? false,
        rotateInt: settings.rotateInterval ?? 5,
        rotateMsgs: normalizeRotateMessages(settings.rotateMessages)
    };
}

function pageSettings(settings, config, client, API_SECRET) {
    const {
        maxSessions,
        rateLimitReq,
        antiRaid,
        idleHrs,
        voiceDmMode,
        botStatus,
        botPlatform,
        botActivity,
        botNote,
        previewNote,
        actType,
        botName,
        statusColor,
        presenceState
    } = buildSettingsPageView(settings, config, client);

    return shell("ตั้งค่าระบบ", `
<div class="container">
<h1 class="page-title gradient-text">⚙️ ตั้งค่าระบบ</h1>
<p class="page-sub">จัดการการตั้งค่าทั้งหมดจากหน้าเว็บ — มีผลทันทีโดยไม่ต้องรีสตาร์ต</p>
${navBar("/settings")}

<div id="__msg" class="msg-toast"></div>

<div class="card">
    <h3>🎛️ การตั้งค่าทั่วไป</h3>

    <label>จำนวน Session พร้อมกันสูงสุด</label>
    <input type="number" id="maxSessions" value="${maxSessions}" min="1" max="1000">

    <label>จำนวนคำขอ API สูงสุดต่อนาที</label>
    <input type="number" id="rateLimitRequests" value="${rateLimitReq}" min="1" max="60">

    <label>หยุดอัตโนมัติเมื่อไม่มีการใช้งาน (ชั่วโมง)</label>
    <input type="number" id="idleTimeoutHrs" value="${idleHrs}" min="1" max="168">

    <label>ระบบ Anti-Raid Tag</label>
    <select id="antiRaidEnabled">
        <option value="true" ${selectedAttr(antiRaid, true)}>✅ เปิดใช้งาน</option>
        <option value="false" ${selectedAttr(antiRaid, false)}>❌ ปิดใช้งาน</option>
    </select>

    <label>Voice DM — ระดับการแจ้งเตือนส่วนตัว</label>
    <select id="voiceDmMode">
        <option value="important_only" ${selectedAttr(voiceDmMode, "important_only")}>🛡️ เฉพาะเรื่องสำคัญ (แนะนำ)</option>
        <option value="all" ${selectedAttr(voiceDmMode, "all")}>📨 แจ้งทุกสถานะ</option>
        <option value="off" ${selectedAttr(voiceDmMode, "off")}>🔕 ปิด DM ทั้งหมด</option>
    </select>

    <button type="button" class="btn btn-primary" onclick="saveSettings()">💾 บันทึกการตั้งค่าทั่วไป</button>
</div>

<div class="card">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;flex-wrap:wrap;gap:8px;">
        <h3 style="margin:0;">🖼️ ตัวอย่างโปรไฟล์และแพลตฟอร์มบอท</h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="badge" id="previewStatusBadge" style="background:rgba(34,197,94,0.18);color:#4ade80;">🟢 ${escapeHtml(presenceState.currentStatusMetadata?.name || "Online")}</span>
            <span class="badge" id="previewPlatformBadge" style="background:rgba(124,58,237,0.2);color:#c4b5fd;">${escapeHtml(presenceState.currentPlatformConfig?.icon || "💻")} ${escapeHtml(presenceState.currentPlatformConfig?.name || "Desktop")}</span>
        </div>
    </div>

    <div class="preview" style="position:relative;">
        <div class="av" style="position:relative;width:54px;height:54px;font-size:28px;">
            🤖
            <div class="av-dot" id="previewDot" style="background:${statusColor};"></div>
            <div id="previewPlatformIcon" style="position:absolute;bottom:-4px;right:-4px;font-size:16px;background:var(--bg2);border-radius:50%;padding:2px;box-shadow:0 2px 4px rgba(0,0,0,0.5);">${escapeHtml(presenceState.currentPlatformConfig?.icon || "💻")}</div>
        </div>
        <div style="margin-left:14px;">
            <div style="font-weight:900;color:var(--text);display:flex;align-items:center;gap:6px;">
                <span>${botName}</span>
                <span class="badge" style="font-size:0.65em;background:rgba(124,58,237,0.3);color:#d8b4fe;">BOT</span>
            </div>
            <div id="previewActivity" style="font-size:0.8em;color:var(--text2);margin-top:3px;">${botActivity}</div>
            <div id="previewNote" style="font-size:0.72em;color:var(--text3);margin-top:3px;">${previewNote}</div>
        </div>
    </div>
</div>

<div class="card">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
        <h3 style="margin:0;">🟢 Online Presence Status — สถานะออนไลน์บนโปรไฟล์</h3>
        <span class="badge" style="background:rgba(34,197,94,0.15);color:#4ade80;">Active: ${escapeHtml(presenceState.currentStatus.toUpperCase())}</span>
    </div>
    <p style="font-size:0.82em;color:var(--text3);margin-bottom:14px;">ควบคุมสถานะการออนไลน์ของโปรไฟล์บอท (Online, Idle, Do Not Disturb, Invisible) มีผลเรียลไทม์บนเซิร์ฟเวอร์ Discord</p>

    <label for="botStatus">สถานะบอท (Online Status)</label>
    <select id="botStatus" onchange="updatePresencePreview()">
        <option value="online" ${selectedAttr(botStatus, "online")}>🟢 Online — ออนไลน์พร้อมใช้งาน</option>
        <option value="idle" ${selectedAttr(botStatus, "idle")}>🌙 Idle — ไม่อยู่ / สแตนด์บาย</option>
        <option value="dnd" ${selectedAttr(botStatus, "dnd")}>⛔ Do Not Disturb — ห้ามรบกวน</option>
        <option value="invisible" ${selectedAttr(botStatus, "invisible")}>⚫ Invisible — ซ่อนตัว / ออฟไลน์</option>
    </select>

    <div style="margin-top:12px;padding:12px;background:rgba(255,255,255,0.02);border-radius:8px;border:1px solid var(--border);">
        <details>
            <summary style="cursor:pointer;color:var(--text2);font-weight:600;font-size:0.88em;">⚙️ กิจกรรมและข้อความประกอบ (Activity & Note - ตัวเลือกเสริม)</summary>
            <div style="margin-top:10px;">
                <label for="botActivityType">ประเภทกิจกรรม</label>
                <select id="botActivityType">
                    <option value="WATCHING" ${selectedAttr(actType, "WATCHING")}>👁️ กำลังดู</option>
                    <option value="LISTENING" ${selectedAttr(actType, "LISTENING")}>🎧 กำลังฟัง</option>
                    <option value="PLAYING" ${selectedAttr(actType, "PLAYING")}>🎮 กำลังเล่น</option>
                    <option value="COMPETING" ${selectedAttr(actType, "COMPETING")}>🏆 กำลังแข่ง</option>
                </select>

                <label for="botActivity" style="margin-top:8px;">ข้อความกิจกรรม</label>
                <input id="botActivity" value="${botActivity}" maxlength="128" oninput="updatePresencePreview()">

                <label for="botNote" style="margin-top:8px;">Note เพิ่มเติม</label>
                <input id="botNote" value="${botNote}" maxlength="128" oninput="updatePresencePreview()">
            </div>
        </details>
    </div>

    <div style="margin-top:14px;">
        <button type="button" class="btn btn-primary" onclick="savePresenceStatus()">💾 บันทึกสถานะบอท (Save Status)</button>
    </div>
</div>

<div class="card">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
        <h3 style="margin:0;">📱 Client Platform / Device Indicator — ไอคอนอุปกรณ์และแพลตฟอร์ม</h3>
        <span class="badge" style="background:rgba(124,58,237,0.2);color:#c4b5fd;">Current: ${escapeHtml(presenceState.currentPlatformConfig?.name || "Desktop")}</span>
    </div>
    <p style="font-size:0.82em;color:var(--text3);margin-bottom:14px;">ควบคุมการระบุแพลตฟอร์มใน Gateway IDENTIFY เพื่อแสดงไอคอนประเภทอุปกรณ์บนโปรไฟล์บอท</p>

    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;margin-bottom:14px;">
        ${presenceState.supportedPlatforms.map(p => `
            <div style="padding:10px;border-radius:8px;background:${p.id === botPlatform ? 'rgba(124,58,237,0.18)' : 'rgba(255,255,255,0.03)'};border:1px solid ${p.id === botPlatform ? 'var(--accent)' : 'var(--border)'};">
                <div style="display:flex;align-items:center;gap:6px;">
                    <span style="font-size:1.2em;">${p.icon}</span>
                    <strong style="color:var(--text);font-size:0.9em;">${escapeHtml(p.name)}</strong>
                </div>
                <div style="margin-top:4px;">
                    <span class="badge" style="font-size:0.7em;background:rgba(255,255,255,0.08);color:var(--accent3);">${escapeHtml(p.badge)}</span>
                </div>
                <div style="font-size:0.75em;color:var(--text3);margin-top:4px;">
                    ${escapeHtml(p.indicator)}
                </div>
            </div>
        `).join("")}
    </div>

    <label for="botPlatformSelect">เลือกแพลตฟอร์มที่ต้องการใช้งาน (Platform Selection)</label>
    <select id="botPlatformSelect" onchange="updatePlatformSelectionPreview()">
        ${presenceState.supportedPlatforms.map(p => `
            <option value="${p.id}" ${selectedAttr(botPlatform, p.id)}>${p.icon} ${escapeHtml(p.name)} [${escapeHtml(p.badge)}]</option>
        `).join("")}
    </select>

    <div style="font-size:0.82em;color:var(--text3);margin:12px 0;padding:10px 14px;background:rgba(234,179,8,0.08);border-radius:6px;border-left:3px solid var(--yellow2);">
        ⚠️ <strong>Gateway Cooldown Guard:</strong> การเปลี่ยนแพลตฟอร์มจะสั่ง Shard ทำการ Re-identify ใหม่ ซึ่งมีระบบป้องกัน Cooldown 15 วินาทีเพื่อป้องกัน Gateway 429 Rate Limit
    </div>

    <button type="button" class="btn btn-primary" onclick="savePresencePlatform()">🚀 เปลี่ยนแพลตฟอร์ม (Change Platform)</button>
</div>

<div class="card">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
        <h3 style="margin:0;">🔁 Presence & Platform Rotation Scheduler — สลับสถานะ & แพลตฟอร์มอัตโนมัติ</h3>
        <span id="rotStatusBadge" class="badge" style="background:${presenceState.rotation?.isRunning ? 'rgba(34,197,94,0.2)' : 'rgba(239,68,68,0.2)'};color:${presenceState.rotation?.isRunning ? '#4ade80' : '#f87171'};">
            ${presenceState.rotation?.isRunning ? '🟢 ทำงานอยู่ (Active)' : '⏸️ หยุดชั่วคราว (Paused)'}
        </span>
    </div>
    <p style="font-size:0.82em;color:var(--text3);margin-bottom:14px;">ตั้งเวลาสลับสถานะและแพลตฟอร์มแบบลำดับคิว โดยแต่ละรายการสามารถกำหนดระยะเวลาอิสระต่อกัน (Per-item Timers) พร้อมกู้คืนอัตโนมัติเมื่อรีสตาร์ต</p>

    <div id="rotationStatusBanner" style="padding:12px;background:rgba(255,255,255,0.03);border-radius:8px;border:1px solid var(--border);margin-bottom:14px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;">
        <div>
            <div style="font-size:0.85em;color:var(--text2);">
                กำลังรัน: <strong id="rotActiveName" style="color:#fff;">${escapeHtml(presenceState.rotation?.currentItem?.name || "ยังไม่มีรายการรัน")}</strong>
            </div>
            <div style="font-size:0.78em;color:var(--text3);margin-top:2px;">
                รายการถัดไป: <span id="rotNextName">${escapeHtml(presenceState.rotation?.nextItem?.name || "สิ้นสุดคิว")}</span> | 
                เหลือเวลา: <span id="rotTimeRemaining">${presenceState.rotation?.remainingSeconds ? Math.ceil(presenceState.rotation.remainingSeconds / 60) + ' นาที' : '-'}</span>
            </div>
        </div>
        <div>
            <button type="button" id="btnToggleRot" class="btn btn-sm ${presenceState.rotation?.isRunning ? 'btn-danger' : 'btn-success'}" onclick="togglePresenceRotation()">
                ${presenceState.rotation?.isRunning ? '⏸️ หยุดชั่วคราว' : '▶️ เริ่มทำงาน'}
            </button>
        </div>
    </div>

    <div class="table-scroll" style="margin-bottom:14px;">
        <table id="rotationTable" style="width:100%;text-align:left;border-collapse:collapse;">
            <thead>
                <tr style="border-bottom:1px solid var(--border);color:var(--text2);font-size:0.85em;">
                    <th style="padding:8px;width:45px;text-align:center;">เปิด</th>
                    <th style="padding:8px;">ชื่อรายการ</th>
                    <th style="padding:8px;width:125px;">ประเภท</th>
                    <th style="padding:8px;width:130px;">สถานะ</th>
                    <th style="padding:8px;width:140px;">แพลตฟอร์ม</th>
                    <th style="padding:8px;width:100px;">เวลา (นาที)</th>
                    <th style="padding:8px;width:110px;text-align:center;">จัดการ</th>
                </tr>
            </thead>
            <tbody id="rotationTableBody">
                <!-- Populated dynamically by JS -->
            </tbody>
        </table>
    </div>

    <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button type="button" class="btn btn-info" onclick="addPresenceRotationItem()">➕ เพิ่มรายการสลับสถานะ</button>
        <button type="button" class="btn btn-primary" onclick="savePresenceRotation()">💾 บันทึกตารางสลับสถานะ (Save Rotation)</button>
    </div>
</div>

<div class="card">
    <h3>🎭 Natural Blink — จำลองการเปลี่ยนสถานะตามธรรมชาติ</h3>

    <div class="status-bar" style="margin-bottom:12px;">
        <div class="dot" id="natDot"></div>
        <span id="natTxt" style="font-weight:700;">กำลังโหลด...</span>
        <span id="natBadge" style="color:var(--text3);font-size:0.78em;margin-left:auto;">-- sessions</span>
        <button type="button" id="natRetry" class="btn btn-sm" onclick="loadNatural()" style="display:none;margin-left:8px;">↻ ลองใหม่</button>
    </div>

    <label>เปิด/ปิด Natural Blink</label>
    <select id="naturalEnabled" disabled>
        <option value="true">✅ เปิด</option>
        <option value="false">❌ ปิด</option>
    </select>

    <label>Interval หน่วย ms เช่น 3600000 = 1 ชั่วโมง</label>
    <input type="number" id="naturalInterval" min="60000" step="1000" disabled>

    <label>Duration หน่วย ms เช่น 30000 = 30 วินาที</label>
    <input type="number" id="naturalDuration" min="5000" max="120000" step="1000" disabled>

    <div id="natMsg" class="msg-toast"></div>
    <button type="button" id="natSave" class="btn btn-primary" onclick="saveNatural()" disabled>💾 บันทึก Natural Blink</button>
</div>

<div class="card">
    <h3>🔇 Auto Deaf — ปิดหูอัตโนมัติ</h3>

    <div class="status-bar" style="margin-bottom:12px;">
        <div class="dot" id="adDot"></div>
        <span id="adTxt" style="font-weight:700;">กำลังโหลด...</span>
        <span id="adBadge" style="color:var(--text3);font-size:0.78em;margin-left:auto;">-- sessions</span>
        <button type="button" id="adRetry" class="btn btn-sm" onclick="loadAutoDeaf()" style="display:none;margin-left:8px;">↻ ลองใหม่</button>
    </div>

    <label>เปิด/ปิด Auto Deaf</label>
    <select id="autoDeafEnabled" disabled>
        <option value="true">✅ เปิด</option>
        <option value="false">❌ ปิด</option>
    </select>

    <label>Interval หน่วย ms เช่น 3600000 = 1 ชั่วโมง</label>
    <input type="number" id="autoDeafInterval" min="60000" step="1000" disabled>

    <label>เปิดหูนานเท่าไร หน่วย ms เช่น 60000 = 1 นาที</label>
    <input type="number" id="autoDeafOpenDuration" min="5000" max="600000" step="1000" disabled>

    <div id="adMsg" class="msg-toast"></div>
    <button type="button" id="adSave" class="btn btn-primary" onclick="saveAutoDeaf()" disabled>💾 บันทึก Auto Deaf</button>
</div>
</div>

<script>
const SECRET='';
let rotItems = ${serializeForScript(presenceState.rotation?.items)};
let rotIsRunning = ${presenceState.rotation?.isRunning === true};
const PLATFORMS = ${serializeForScript(presenceState.supportedPlatforms)};

function showMsg(msg, ok){
    const el=document.getElementById('__msg');
    el.style.display='block';
    el.style.background=ok?'rgba(20,83,45,.28)':'rgba(127,29,29,.28)';
    el.style.border=ok?'1px solid rgba(34,197,94,.35)':'1px solid rgba(239,68,68,.35)';
    el.style.color=ok?'var(--green2)':'var(--red2)';
    el.textContent=msg;
    clearTimeout(el.__t);
    el.__t=setTimeout(()=>el.style.display='none',4500);
}

const FEATURE_CONTROL_IDS={
    nat:['naturalEnabled','naturalInterval','naturalDuration','natSave'],
    ad:['autoDeafEnabled','autoDeafInterval','autoDeafOpenDuration','adSave']
};

function setFeatureControls(prefix, enabled){
    (FEATURE_CONTROL_IDS[prefix]||[]).forEach(id=>{
        const el=document.getElementById(id);
        if(el) el.disabled=!enabled;
    });
}

function showFeatureLoadFailure(prefix, label, error){
    setFeatureControls(prefix,false);
    const dot=document.getElementById(prefix+'Dot');
    const txt=document.getElementById(prefix+'Txt');
    const badge=document.getElementById(prefix+'Badge');
    const retry=document.getElementById(prefix+'Retry');
    const msg=document.getElementById(prefix+'Msg');
    if(dot){
        dot.className='dot';
        dot.style.background='var(--yellow2)';
        dot.style.boxShadow='none';
    }
    if(txt){
        txt.textContent='⚠️ โหลดสถานะ '+label+' ไม่ได้';
        txt.style.color='var(--yellow2)';
    }
    if(badge) badge.textContent='ข้อมูลอาจเก่า';
    if(retry) retry.style.display='inline-flex';
    if(msg){
        msg.style.display='block';
        msg.style.color='var(--yellow2)';
        msg.textContent='⚠️ '+(error?.message||'เชื่อมต่อไม่ได้')+' — กรุณาลองใหม่ก่อนแก้ไข';
    }
}

function markFeatureLoaded(prefix){
    setFeatureControls(prefix,true);
    const retry=document.getElementById(prefix+'Retry');
    const msg=document.getElementById(prefix+'Msg');
    if(retry) retry.style.display='none';
    if(msg){
        msg.style.display='none';
        msg.textContent='';
    }
}

function updatePresencePreview(){
    const status=document.getElementById('botStatus').value;
    const activity=document.getElementById('botActivity')?.value?.trim()||'ระบบออนช่องเสียง';
    const note=document.getElementById('botNote')?.value?.trim();

    const colors={
        online:'#4ade80',
        idle:'#fbbf24',
        dnd:'#f87171',
        invisible:'transparent'
    };

    const dot=document.getElementById('previewDot');
    if(dot) dot.style.background=colors[status]||colors.online;
    const actEl=document.getElementById('previewActivity');
    if(actEl) actEl.textContent=activity;
    const noteEl=document.getElementById('previewNote');
    if(noteEl) noteEl.textContent=note||'ไม่มี note';

    const statusBadge=document.getElementById('previewStatusBadge');
    if(statusBadge){
        const names={online:'🟢 Online',idle:'🌙 Idle',dnd:'⛔ DND',invisible:'⚫ Invisible'};
        statusBadge.textContent=names[status]||status;
    }
}

function updatePlatformSelectionPreview(){
    const plat=document.getElementById('botPlatformSelect')?.value||'desktop';
    const found=PLATFORMS.find(p=>p.id===plat);
    const icon=found?.icon||'💻';
    const previewIconEl=document.getElementById('previewPlatformIcon');
    if(previewIconEl) previewIconEl.textContent=icon;
    const badgeEl=document.getElementById('previewPlatformBadge');
    if(badgeEl) badgeEl.textContent=icon+' '+plat;
}

async function savePresenceStatus(){
    const status=document.getElementById('botStatus').value;
    const activity=document.getElementById('botActivity')?.value?.trim();
    const note=document.getElementById('botNote')?.value?.trim();
    const botActivityType=document.getElementById('botActivityType')?.value;

    try{
        const r=await fetch('/api/presence/status',{
            method:'POST',
            headers:{'Content-Type':'application/json','Authorization':SECRET},
            body:JSON.stringify({status})
        });
        const d=await r.json();

        if(activity){
            const presRes = await fetch('/api/presence',{
                method:'POST',
                headers:{'Content-Type':'application/json','Authorization':SECRET},
                body:JSON.stringify({botStatus:status,botActivityType,botActivity:activity,botNote:note})
            });
            if(!presRes.ok){
                const presData = await presRes.json().catch(()=>({}));
                showMsg('❌ '+(presData.error||'บันทึกกิจกรรมไม่สำเร็จ'), false);
                return;
            }
        }

        showMsg(d.success?'✅ บันทึกสถานะบอทสำเร็จ':'❌ '+(d.error||'บันทึกไม่สำเร็จ'),d.success);
        updatePresencePreview();
    }catch(e){
        showMsg('❌ เชื่อมต่อไม่ได้',false);
    }
}

async function savePresencePlatform(){
    const platform=document.getElementById('botPlatformSelect').value;
    try{
        const r=await fetch('/api/presence/platform',{
            method:'POST',
            headers:{'Content-Type':'application/json','Authorization':SECRET},
            body:JSON.stringify({platform})
        });
        const d=await r.json();
        if(d.success){
            showMsg(d.changed?'✅ เปลี่ยนแพลตฟอร์มเป็น '+d.platform+' เรียบร้อยแล้ว':'ℹ️ แพลตฟอร์มนี้เปิดใช้งานอยู่แล้ว',true);
            updatePlatformSelectionPreview();
        }else{
            showMsg('❌ '+(d.error||'เปลี่ยนแพลตฟอร์มไม่สำเร็จ'),false);
        }
    }catch(e){
        showMsg('❌ เชื่อมต่อไม่ได้',false);
    }
}

function renderRotationTable(){
    const tbody=document.getElementById('rotationTableBody');
    if(!tbody) return;
    if(!rotItems || !rotItems.length){
        tbody.innerHTML='<tr><td colspan="7" style="text-align:center;padding:18px;color:var(--text3);">ยังไม่มีรายการสลับสถานะในตาราง</td></tr>';
        return;
    }
    let html='';
    for(let idx=0; idx<rotItems.length; idx++){
        const item=rotItems[idx];
        const isFirst = idx===0;
        const isLast = idx===(rotItems.length-1);
        const isStatusOnly = item.type === 'status';
        const isPlatformOnly = item.type === 'platform';
        const isCombined = item.type === 'combined' || item.type === 'both';

        html += '<tr id="rot-row-'+idx+'" style="border-bottom:1px solid rgba(255,255,255,0.05);">'
            + '<td style="padding:6px;text-align:center;">'
            + '<input type="checkbox" id="rot-en-'+idx+'" '+(item.enabled ? 'checked' : '')+' onchange="rotItems['+idx+'].enabled=this.checked">'
            + '</td>'
            + '<td style="padding:6px;">'
            + '<input type="text" id="rot-name-'+idx+'" value="'+(item.name||'').replace(/"/g,'&quot;')+'" style="width:100%;font-size:0.85em;padding:4px 8px;" onchange="rotItems['+idx+'].name=this.value">'
            + '</td>'
            + '<td style="padding:6px;">'
            + '<select id="rot-type-'+idx+'" style="font-size:0.8em;padding:4px;" onchange="rotItems['+idx+'].type=this.value; renderRotationTable();">'
            + '<option value="combined" '+(isCombined?'selected':'')+'>สถานะ & แพลตฟอร์ม</option>'
            + '<option value="status" '+(isStatusOnly?'selected':'')+'>สถานะอย่างเดียว</option>'
            + '<option value="platform" '+(isPlatformOnly?'selected':'')+'>แพลตฟอร์มอย่างเดียว</option>'
            + '</select>'
            + '</td>'
            + '<td style="padding:6px;">'
            + (isPlatformOnly
                ? '<span style="color:var(--text3);font-size:0.8em;">(ไม่เปลี่ยน)</span>'
                : '<select id="rot-status-'+idx+'" style="font-size:0.8em;padding:4px;" onchange="rotItems['+idx+'].status=this.value">'
                + '<option value="online" '+(item.status==='online'?'selected':'')+'>🟢 Online</option>'
                + '<option value="idle" '+(item.status==='idle'?'selected':'')+'>🌙 Idle</option>'
                + '<option value="dnd" '+(item.status==='dnd'?'selected':'')+'>⛔ DND</option>'
                + '<option value="invisible" '+(item.status==='invisible'?'selected':'')+'>⚫ Invisible</option>'
                + '</select>')
            + '</td>'
            + '<td style="padding:6px;">'
            + (isStatusOnly
                ? '<span style="color:var(--text3);font-size:0.8em;">(ไม่เปลี่ยน)</span>'
                : '<select id="rot-plat-'+idx+'" style="font-size:0.8em;padding:4px;" onchange="rotItems['+idx+'].platform=this.value">'
                + PLATFORMS.map(p => '<option value="'+p.id+'" '+(item.platform===p.id?'selected':'')+'>'+p.icon+' '+p.name+'</option>').join('')
                + '</select>')
            + '</td>'
            + '<td style="padding:6px;">'
            + '<input type="number" id="rot-dur-'+idx+'" value="'+(item.durationMinutes||5)+'" min="1" max="1440" style="width:70px;font-size:0.85em;padding:4px;" onchange="rotItems['+idx+'].durationMinutes=Number(this.value)||5">'
            + '</td>'
            + '<td style="padding:6px;text-align:center;">'
            + '<button type="button" class="btn btn-sm" style="padding:2px 6px;" onclick="movePresenceRotationItem('+idx+',-1)" '+(isFirst?'disabled':'')+'>⬆️</button> '
            + '<button type="button" class="btn btn-sm" style="padding:2px 6px;" onclick="movePresenceRotationItem('+idx+',1)" '+(isLast?'disabled':'')+'>⬇️</button> '
            + '<button type="button" class="btn btn-danger btn-sm" style="padding:2px 6px;" onclick="removePresenceRotationItem('+idx+')">🗑️</button>'
            + '</td>'
            + '</tr>';
    }
    tbody.innerHTML=html;
}

function addPresenceRotationItem(){
    rotItems.push({
        id:'item_'+Date.now()+'_'+Math.random().toString(36).slice(2,6),
        name:'รายการใหม่ '+(rotItems.length+1),
        type:'combined',
        status:'online',
        platform:'desktop',
        durationMinutes:5,
        enabled:true
    });
    renderRotationTable();
}

function removePresenceRotationItem(idx){
    rotItems.splice(idx,1);
    renderRotationTable();
}

function movePresenceRotationItem(idx,dir){
    const targetIdx=idx+dir;
    if(targetIdx<0||targetIdx>=rotItems.length) return;
    const temp=rotItems[idx];
    rotItems[idx]=rotItems[targetIdx];
    rotItems[targetIdx]=temp;
    renderRotationTable();
}

async function savePresenceRotation(){
    rotItems.forEach((item,idx)=>{
        const enEl=document.getElementById('rot-en-'+idx);
        const nameEl=document.getElementById('rot-name-'+idx);
        const typeEl=document.getElementById('rot-type-'+idx);
        const statusEl=document.getElementById('rot-status-'+idx);
        const platEl=document.getElementById('rot-plat-'+idx);
        const durEl=document.getElementById('rot-dur-'+idx);
        if(enEl) item.enabled=enEl.checked;
        if(nameEl) item.name=nameEl.value.trim()||item.name;
        if(typeEl) {
            const rawType = typeEl.value;
            item.type = (rawType === 'both' || rawType === 'combined') ? 'combined' : rawType;
        }
        if(item.type === 'status') {
            item.platform = null;
        } else if(platEl && platEl.value) {
            item.platform = platEl.value;
        }
        if(item.type === 'platform') {
            item.status = null;
        } else if(statusEl && statusEl.value) {
            item.status = statusEl.value;
        }
        if(durEl) item.durationMinutes=Math.max(1,Number(durEl.value)||5);
    });

    try{
        const r=await fetch('/api/presence/rotation',{
            method:'POST',
            headers:{'Content-Type':'application/json','Authorization':SECRET},
            body:JSON.stringify({enabled:rotIsRunning,items:rotItems})
        });
        const d=await r.json();
        showMsg(d.success?'✅ บันทึกตารางสลับสถานะเรียบร้อยแล้ว':'❌ '+(d.error||'บันทึกไม่สำเร็จ'),d.success);
    }catch(e){
        showMsg('❌ เชื่อมต่อไม่ได้',false);
    }
}

async function togglePresenceRotation(){
    try{
        const r=await fetch('/api/presence/rotation/toggle',{
            method:'POST',
            headers:{'Authorization':SECRET}
        });
        const d=await r.json();
        if(d.success){
            rotIsRunning=d.enabled;
            const btn=document.getElementById('btnToggleRot');
            const badge=document.getElementById('rotStatusBadge');
            if(btn){
                btn.className='btn btn-sm '+(rotIsRunning?'btn-danger':'btn-success');
                btn.textContent=rotIsRunning?'⏸️ หยุดชั่วคราว':'▶️ เริ่มทำงาน';
            }
            if(badge){
                badge.style.background=rotIsRunning?'rgba(34,197,94,0.2)':'rgba(239,68,68,0.2)';
                badge.style.color=rotIsRunning?'#4ade80':'#f87171';
                badge.textContent=rotIsRunning?'🟢 ทำงานอยู่ (Active)':'⏸️ หยุดชั่วคราว (Paused)';
            }
            showMsg(rotIsRunning?'▶️ เริ่มทำงานตารางสลับสถานะแล้ว':'⏸️ หยุดตารางสลับสถานะชั่วคราวแล้ว',true);
        }else{
            showMsg('❌ '+(d.error||'ดำเนินการไม่สำเร็จ'),false);
        }
    }catch(e){
        showMsg('❌ เชื่อมต่อไม่ได้',false);
    }
}

const savePresence=savePresenceStatus;
const saveRotate=savePresenceRotation;

async function loadNatural(){
    try{
        const r=await fetch('/api/settings/natural');
        if(!r.ok) throw new Error('HTTP '+r.status);

        const d=await r.json();
        if(!d.success) throw new Error(d.error||'โหลดสถานะไม่สำเร็จ');

        const s=d.settings || {};

        document.getElementById('naturalEnabled').value=String(!!s.enabled);
        document.getElementById('naturalInterval').value=String(s.intervalMs || 3600000);
        document.getElementById('naturalDuration').value=String(s.durationMs || 30000);

        const dot=document.getElementById('natDot');
        const txt=document.getElementById('natTxt');
        const badge=document.getElementById('natBadge');

        if(s.enabled){
            dot.className='dot online';
            txt.textContent='🟢 Natural Blink เปิดอยู่';
            txt.style.color='var(--green2)';
        }else{
            dot.className='dot';
            dot.style.background='var(--text3)';
            dot.style.boxShadow='none';
            txt.textContent='⭕ ปิดอยู่';
            txt.style.color='var(--text3)';
        }

        badge.textContent=(s.activeTimers || 0)+' sessions';
        markFeatureLoaded('nat');
    }catch(e){
        showFeatureLoadFailure('nat','Natural Blink',e);
    }
}

async function saveNatural(){
    const enabled=document.getElementById('naturalEnabled').value==='true';
    const intervalMs=Number.parseInt(document.getElementById('naturalInterval').value,10)||3600000;
    const durationMs=Number.parseInt(document.getElementById('naturalDuration').value,10)||30000;
    const msgEl=document.getElementById('natMsg');

    msgEl.style.display='block';
    msgEl.style.color='var(--text2)';
    msgEl.textContent='⏳ กำลังบันทึก...';

    try{
        const r=await fetch('/api/settings/natural',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':SECRET
            },
            body:JSON.stringify({enabled,intervalMs,durationMs})
        });

        const d=await r.json();

        if(d.success){
            msgEl.style.color='var(--green2)';
            msgEl.textContent=enabled
                ? '✅ เปิดแล้ว! Blink ทุก '+Math.round(intervalMs/60000)+' นาที ค้าง '+Math.round(durationMs/1000)+' วิ'
                : '✅ ปิด Natural Blink แล้ว';
            await loadNatural();
        }else{
            msgEl.style.color='var(--red2)';
            msgEl.textContent='❌ '+(d.error||'Unknown');
        }
    }catch(e){
        msgEl.style.color='var(--red2)';
        msgEl.textContent='❌ เชื่อมต่อไม่ได้';
    }
}

async function loadAutoDeaf(){
    try{
        const r=await fetch('/api/settings/auto-deaf');
        if(!r.ok) throw new Error('HTTP '+r.status);

        const d=await r.json();
        if(!d.success) throw new Error(d.error||'โหลดสถานะไม่สำเร็จ');

        const s=d.settings || {};

        document.getElementById('autoDeafEnabled').value=String(!!s.enabled);
        document.getElementById('autoDeafInterval').value=String(s.intervalMs || 3600000);
        document.getElementById('autoDeafOpenDuration').value=String(s.openDurationMs || 60000);

        const dot=document.getElementById('adDot');
        const txt=document.getElementById('adTxt');
        const badge=document.getElementById('adBadge');

        if(s.enabled){
            dot.className='dot online';
            txt.textContent='🟢 Auto Deaf เปิดอยู่';
            txt.style.color='var(--green2)';
        }else{
            dot.className='dot';
            dot.style.background='var(--text3)';
            dot.style.boxShadow='none';
            txt.textContent='⭕ ปิดอยู่';
            txt.style.color='var(--text3)';
        }

        badge.textContent=(s.activeTimers || 0)+' sessions';
        markFeatureLoaded('ad');
    }catch(e){
        showFeatureLoadFailure('ad','Auto Deaf',e);
    }
}

async function saveAutoDeaf(){
    const enabled=document.getElementById('autoDeafEnabled').value==='true';
    const intervalMs=Number.parseInt(document.getElementById('autoDeafInterval').value,10)||3600000;
    const openDurationMs=Number.parseInt(document.getElementById('autoDeafOpenDuration').value,10)||60000;
    const msgEl=document.getElementById('adMsg');

    msgEl.style.display='block';
    msgEl.style.color='var(--text2)';
    msgEl.textContent='⏳ กำลังบันทึก...';

    try{
        const r=await fetch('/api/settings/auto-deaf',{
            method:'POST',
            headers:{
                'Content-Type':'application/json',
                'Authorization':SECRET
            },
            body:JSON.stringify({enabled,intervalMs,openDurationMs})
        });

        const d=await r.json();

        if(d.success){
            const intMin=Math.round(intervalMs/60000);
            const durText=openDurationMs>=60000
                ? Math.round(openDurationMs/60000)+' นาที'
                : Math.round(openDurationMs/1000)+' วิ';

            msgEl.style.color='var(--green2)';
            msgEl.textContent=enabled
                ? '✅ เปิดแล้ว! เปิดหูทุก '+intMin+' นาที ค้าง '+durText
                : '✅ ปิด Auto Deaf แล้ว';

            await loadAutoDeaf();
        }else{
            msgEl.style.color='var(--red2)';
            msgEl.textContent='❌ '+(d.error||'Unknown');
        }
    }catch(e){
        msgEl.style.color='var(--red2)';
        msgEl.textContent='❌ เชื่อมต่อไม่ได้';
    }
}

loadNatural();
loadAutoDeaf();
renderRotationTable();
</script>`);
}

// ════════════════════════════════════════════════════════════════════════════
//  📤  REGISTER ROUTES (เรียกจาก index.js)
// ════════════════════════════════════════════════════════════════════════════
function registerViewRoutes({
    app,
    sessionManager,
    voiceWorker,
    commands,
    webLogs,
    MAX_LOGS,
    client,
    API_SECRET,
    disabledCommands,
    commandAuditLog,
    config
}) {
    app.get("/", auth.requirePin, (req, res) => {
        res.send(pageHome(API_SECRET));
    });

    app.get("/status", auth.requirePin, (req, res) => {
        res.send(pageStatus());
    });

    app.get("/settings", auth.requirePin, async (req, res) => {
        const settings = await sessionManager.getAllSettings();
        res.send(pageSettings(settings, config, client, API_SECRET));
    });

    app.get("/commands", auth.requirePin, (req, res) => {
        res.send(pageCommands(commands, disabledCommands, commandAuditLog, API_SECRET));
    });

    app.get("/approved", auth.requirePin, async (req, res) => {
        if (!client.isReady()) {
            return res.send(shell("กำลังเตรียมระบบ", `
<div class="container">
<h1 class="page-title gradient-text">⏳ กำลังเตรียมระบบ</h1>
<p class="page-sub">บอทยังไม่พร้อม กรุณารอสักครู่</p>
${navBar("/approved")}
</div>`));
        }

        const guildList = [...client.guilds.cache.values()].map(g => ({
            guildId: g.id,
            guildName: g.name,
            memberCount: g.memberCount,
            joinedAt: g.joinedTimestamp
        }));
        res.send(pageApproved(guildList, client, API_SECRET));
    });

    app.get("/join-campaign", auth.requirePin, (req, res) => {
        res.send(buildJoinCampaignPage());
    });

    app.get("/logs", auth.requirePin, (req, res) => {
        res.send(pageLogs(webLogs, MAX_LOGS));
    });

    app.get("/logs/voice", auth.requirePin, (req, res) => {
        res.send(pageVoiceLogs(voiceWorker.getVoiceLogs()));
    });

    app.get("/docs", auth.requirePin, (req, res) => {
        res.send(pageDocs());
    });

    app.get("/quests", auth.requirePin, (req, res) => {
        res.send(pageQuests());
    });

    app.get("/database", auth.requirePin, (req, res) => {
        res.send(buildDatabaseCenterPage());
    });

    app.get("/session/:sessionId", auth.requirePin, (req, res) => {
        res.send(pageSessionDetail());
    });
}

function pageQuests() {
    return shell("บันทึก Quest", `
<div class="container-lg">
<h1 class="page-title gradient-text">🎯 บันทึกการทำ Quest อัตโนมัติ</h1>
<p class="page-sub">ประวัติการใช้งานและรายละเอียดบัญชีที่ส่งทำเควสต์ผ่านพาเนล</p>
${navBar("/quests")}

<div class="stats-grid" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px; margin-bottom:20px;">
    <div class="card" style="padding:16px; text-align:center;">
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">จำนวนรอบทั้งหมด</div>
        <div id="statTotalSessions" style="font-size:24px; font-weight:bold; color:var(--text);">-</div>
    </div>
    <div class="card" style="padding:16px; text-align:center;">
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">บัญชีที่ดำเนินการ</div>
        <div id="statTotalAccounts" style="font-size:24px; font-weight:bold; color:var(--blue2);">-</div>
    </div>
    <div class="card" style="padding:16px; text-align:center;">
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">เควสต์ที่สำเร็จ</div>
        <div id="statCompletedQuests" style="font-size:24px; font-weight:bold; color:var(--green2);">-</div>
    </div>
    <div class="card" style="padding:16px; text-align:center;">
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">กำลังดำเนินการ</div>
        <div id="statRunningSessions" style="font-size:24px; font-weight:bold; color:var(--yellow2);">-</div>
    </div>
    <div class="card" style="padding:16px; text-align:center;">
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">Auto Daily บันทึกไว้</div>
        <div id="statScheduledRunners" style="font-size:24px; font-weight:bold; color:var(--purple2, #a855f7);">-</div>
    </div>
</div>

<div class="card" style="padding:20px; margin-bottom:20px;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:10px;">
        <h2 style="font-size:16px; font-weight:600; margin:0;">🤖 บัญชี Auto Daily ที่บันทึกไว้ในระบบ (ตรวจ 00:00 / 08:00 / 16:00 น.)</h2>
        <button type="button" class="btn btn-sm" onclick="loadScheduledRunners()">🔄 รีเฟรช Auto Daily</button>
    </div>
    <div style="overflow-x:auto;">
        <table class="data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
            <thead>
                <tr style="border-bottom:1px solid var(--border); text-align:left; color:var(--text-muted);">
                    <th style="padding:10px 8px;">ผู้ใช้ / บัญชี</th>
                    <th style="padding:10px 8px;">Owner ID</th>
                    <th style="padding:10px 8px;">Channel</th>
                    <th style="padding:10px 8px;">ตรวจครั้งล่าสุด</th>
                    <th style="padding:10px 8px;">ตรวจครั้งถัดไป</th>
                    <th style="padding:10px 8px;">สถานะ / ข้อผิดพลาด</th>
                    <th style="padding:10px 8px; text-align:center;">จัดการ</th>
                </tr>
            </thead>
            <tbody id="scheduledRunnersBody">
                <tr><td colspan="7" style="padding:16px; text-align:center; color:var(--text-muted);">กำลังโหลดข้อมูล...</td></tr>
            </tbody>
        </table>
    </div>
</div>

<div class="card" style="padding:20px;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:10px;">
        <h2 style="font-size:16px; font-weight:600; margin:0;">📋 รายการประวัติการทำเควสต์ล่าสุด</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <input type="text" id="questSearchInput" placeholder="🔍 ค้นหาผู้สั่ง / ID..." style="background:var(--bg); border:1px solid var(--border); color:var(--text); padding:5px 10px; border-radius:4px; font-size:13px; outline:none; width:180px;" oninput="filterQuestLogs()">
            <button type="button" class="btn btn-sm" onclick="exportQuestLogsCsv()">📥 Export CSV</button>
            <button type="button" class="btn btn-sm" onclick="loadQuestLogs()">🔄 รีเฟรช</button>
        </div>
    </div>

    <div style="overflow-x:auto;">
        <table class="data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
            <thead>
                <tr style="border-bottom:1px solid var(--border); text-align:left; color:var(--text-muted);">
                    <th style="padding:10px 8px;">เวลา</th>
                    <th style="padding:10px 8px;">ผู้สั่งการ</th>
                    <th style="padding:10px 8px;">สถานะรวม</th>
                    <th style="padding:10px 8px; text-align:center;">จำนวนบัญชี</th>
                    <th style="padding:10px 8px; text-align:center;">เควสต์สำเร็จ</th>
                    <th style="padding:10px 8px;">รายละเอียดบัญชี</th>
                </tr>
            </thead>
            <tbody id="questLogsBody">
                <tr><td colspan="6" style="padding:24px; text-align:center; color:var(--text-muted);">กำลังโหลดข้อมูล...</td></tr>
            </tbody>
        </table>
    </div>

    <div style="display:flex; justify-content:space-between; align-items:center; margin-top:16px; flex-wrap:wrap; gap:8px;">
        <span id="questPageInfo" style="font-size:12px; color:var(--text-muted);">แสดง 0 จาก 0 รายการ</span>
        <div style="display:flex; gap:6px;">
            <button type="button" id="questPrevBtn" class="btn btn-sm" onclick="changeQuestPage(-1)" disabled>◀ ย้อนกลับ</button>
            <button type="button" id="questNextBtn" class="btn btn-sm" onclick="changeQuestPage(1)" disabled>ถัดไป ▶</button>
        </div>
    </div>
</div>
</div>

<script>
let questLogsCache = [];
let currentFilteredLogs = [];
let currentQuestPage = 1;
const QUESTS_PER_PAGE = 10;

function escapeHtmlStr(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatDate(iso) {
    if (!iso) return '-';
    try {
        const d = new Date(iso);
        return d.toLocaleString('th-TH', { hour12: false });
    } catch { return iso; }
}

function renderStatusBadge(status) {
    switch (status) {
        case 'completed':
            return '<span class="badge" style="background:rgba(87,242,135,0.15); color:var(--green2); border:1px solid var(--green2); padding:2px 8px; border-radius:4px; font-weight:600;">สำเร็จ</span>';
        case 'in_progress':
        case 'running':
            return '<span class="badge" style="background:rgba(88,101,242,0.15); color:var(--blue2); border:1px solid var(--blue2); padding:2px 8px; border-radius:4px; font-weight:600;">กำลังทำ...</span>';
        case 'partial_failure':
            return '<span class="badge" style="background:rgba(254,231,92,0.15); color:var(--yellow2); border:1px solid var(--yellow2); padding:2px 8px; border-radius:4px; font-weight:600;">บางส่วนไม่ผ่าน</span>';
        case 'stopped':
            return '<span class="badge" style="background:rgba(150,150,150,0.15); color:#aaa; border:1px solid #777; padding:2px 8px; border-radius:4px; font-weight:600;">สั่งหยุด</span>';
        default:
            return '<span class="badge" style="background:rgba(237,66,69,0.15); color:var(--red2); border:1px solid var(--red2); padding:2px 8px; border-radius:4px; font-weight:600;">ล้มเหลว</span>';
    }
}

function renderQuestRows(logs) {
    const tbody = document.getElementById('questLogsBody');
    if (!logs || logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="padding:24px; text-align:center; color:var(--text-muted);">ไม่พบข้อมูลประวัติการทำเควสต์</td></tr>';
        return;
    }

    tbody.innerHTML = logs.map(log => {
        const accountsHtml = (log.accounts || []).map(acc => {
            const accName = acc.targetUsername ? '@' + acc.targetUsername : 'ไม่ทราบชื่อ';
            const accId = acc.targetUserId || '-';
            const questBadges = (acc.details || []).map(d => {
                const icon = d.completed ? '✅' : (d.error ? '❌' : '⏳');
                return '<div style="font-size:11px; margin-top:2px;">' + icon + ' ' + escapeHtmlStr(d.questName || d.questId) + (d.claimed ? ' 🎁' : '') + '</div>';
            }).join('');

            return '<div style="margin-bottom:8px; padding:6px; background:var(--bg); border-radius:4px; border:1px solid var(--border);">' +
                '<div style="font-weight:600; display:flex; justify-content:space-between; align-items:center;">' +
                    '<span>' + escapeHtmlStr(accName) + ' <span style="font-size:11px; color:var(--text-muted);">(' + escapeHtmlStr(accId) + ')</span></span>' +
                    renderStatusBadge(acc.status) +
                '</div>' +
                '<div style="font-size:11px; color:var(--text-muted); margin-top:2px;">Token: <code>' + escapeHtmlStr(acc.maskedToken) + '</code> | ผ่าน ' + (acc.questsCompleted || 0) + '/' + (acc.questsFound || 0) + ' เควสต์</div>' +
                (acc.errorMessage ? '<div style="font-size:11px; color:var(--red2); margin-top:2px;">❌ ' + escapeHtmlStr(acc.errorMessage) + '</div>' : '') +
                questBadges +
            '</div>';
        }).join('');

        return '<tr style="border-bottom:1px solid var(--border); vertical-align:top;">' +
            '<td style="padding:10px 8px; white-space:nowrap;">' + formatDate(log.createdAt) + '</td>' +
            '<td style="padding:10px 8px;">' +
                '<strong>' + escapeHtmlStr(log.invokerTag) + '</strong><br>' +
                '<span style="font-size:11px; color:var(--text-muted);">ID: ' + escapeHtmlStr(log.invokerId) + '</span>' +
            '</td>' +
            '<td style="padding:10px 8px;">' + renderStatusBadge(log.overallStatus) + '</td>' +
            '<td style="padding:10px 8px; text-align:center;">' + (log.accounts ? log.accounts.length : log.totalTokens) + '</td>' +
            '<td style="padding:10px 8px; text-align:center; font-weight:bold; color:var(--green2);">' +
                (log.accounts || []).reduce((sum, a) => sum + (a.questsCompleted || 0), 0) +
            '</td>' +
            '<td style="padding:10px 8px; min-width:280px;">' + accountsHtml + '</td>' +
        '</tr>';
    }).join('');
}

function renderCurrentQuestPage() {
    const totalItems = currentFilteredLogs.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / QUESTS_PER_PAGE));
    if (currentQuestPage > totalPages) currentQuestPage = totalPages;
    if (currentQuestPage < 1) currentQuestPage = 1;

    const startIdx = (currentQuestPage - 1) * QUESTS_PER_PAGE;
    const pagedLogs = currentFilteredLogs.slice(startIdx, startIdx + QUESTS_PER_PAGE);

    renderQuestRows(pagedLogs);

    const pageInfo = document.getElementById('questPageInfo');
    if (pageInfo) {
        if (totalItems === 0) {
            pageInfo.textContent = 'ไม่พบรายการข้อมูล';
        } else {
            pageInfo.textContent = 'หน้า ' + currentQuestPage + ' / ' + totalPages + ' (แสดง ' + (startIdx + 1) + '-' + Math.min(startIdx + QUESTS_PER_PAGE, totalItems) + ' จาก ' + totalItems + ' รายการ)';
        }
    }

    const prevBtn = document.getElementById('questPrevBtn');
    const nextBtn = document.getElementById('questNextBtn');
    if (prevBtn) prevBtn.disabled = (currentQuestPage <= 1);
    if (nextBtn) nextBtn.disabled = (currentQuestPage >= totalPages);
}

function changeQuestPage(delta) {
    currentQuestPage += delta;
    renderCurrentQuestPage();
}

function filterQuestLogs() {
    const q = (document.getElementById('questSearchInput')?.value || '').trim().toLowerCase();
    if (!q) {
        currentFilteredLogs = questLogsCache.slice();
    } else {
        currentFilteredLogs = questLogsCache.filter(l => {
            if ((l.invokerTag || '').toLowerCase().includes(q)) return true;
            if ((l.invokerId || '').toLowerCase().includes(q)) return true;
            return (l.accounts || []).some(a =>
                (a.targetUsername || '').toLowerCase().includes(q) ||
                (a.targetUserId || '').toLowerCase().includes(q)
            );
        });
    }
    currentQuestPage = 1;
    renderCurrentQuestPage();
}

function exportQuestLogsCsv() {
    if (!questLogsCache || questLogsCache.length === 0) {
        alert('ไม่มีข้อมูลประวัติสำหรับ Export');
        return;
    }

    const headers = ['CreatedAt', 'InvokerTag', 'InvokerId', 'OverallStatus', 'AccountsCount', 'TotalCompletedQuests', 'AccountsSummary'];
    const rows = questLogsCache.map(l => {
        const completed = (l.accounts || []).reduce((sum, a) => sum + (a.questsCompleted || 0), 0);
        const accountsSummary = (l.accounts || []).map(a => (a.targetUsername || 'Unknown') + '(' + (a.targetUserId || '-') + '):' + a.status + ':done=' + (a.questsCompleted || 0)).join(' | ');

        return [
            JSON.stringify(l.createdAt || ''),
            JSON.stringify(l.invokerTag || ''),
            JSON.stringify(l.invokerId || ''),
            JSON.stringify(l.overallStatus || ''),
            (l.accounts ? l.accounts.length : l.totalTokens || 0),
            completed,
            JSON.stringify(accountsSummary)
        ].join(',');
    });

    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'quest_logs_' + new Date().toISOString().slice(0, 10) + '.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

async function loadQuestLogs() {
    try {
        const res = await fetch('/api/quest-logs');
        if (!res.ok) throw new Error('API Error ' + res.status);
        const data = await res.json();
        const logs = data.logs || [];
        questLogsCache = logs;

        let totalAccs = 0;
        let totalDoneQuests = 0;
        let runningCount = 0;

        logs.forEach(l => {
            totalAccs += (l.accounts ? l.accounts.length : (l.totalTokens || 0));
            if (l.overallStatus === 'in_progress') runningCount++;
            (l.accounts || []).forEach(a => {
                totalDoneQuests += (a.questsCompleted || 0);
            });
        });

        document.getElementById('statTotalSessions').textContent = logs.length;
        document.getElementById('statTotalAccounts').textContent = totalAccs;
        document.getElementById('statCompletedQuests').textContent = totalDoneQuests;
        document.getElementById('statRunningSessions').textContent = runningCount;

        filterQuestLogs();
    } catch (err) {
        document.getElementById('questLogsBody').innerHTML = '<tr><td colspan="6" style="padding:24px; text-align:center; color:var(--red2);">⚠️ ดึงข้อมูลประวัติไม่สำเร็จ: ' + escapeHtmlStr(err.message) + '</td></tr>';
    }
}

async function loadScheduledRunners() {
    try {
        const res = await fetch('/api/quest-scheduled');
        if (!res.ok) throw new Error('API Error ' + res.status);
        const data = await res.json();
        const runners = data.runners || [];
        const tbody = document.getElementById('scheduledRunnersBody');
        const countEl = document.getElementById('statScheduledRunners');
        if (countEl) countEl.textContent = runners.length;

        if (!runners.length) {
            tbody.innerHTML = '<tr><td colspan="7" style="padding:16px; text-align:center; color:var(--text-muted);">ไม่มีบัญชี Auto Daily ในระบบ</td></tr>';
            return;
        }

        tbody.innerHTML = runners.map(r => {
            const nextTime = r.nextCheckAt ? formatDate(r.nextCheckAt) : '-';
            const lastTime = r.lastCheckAt ? formatDate(r.lastCheckAt) : '-';
            const errorText = r.lastError ? '<span style="color:var(--red2);">' + escapeHtmlStr(r.lastError) + '</span>' : '<span style="color:var(--green2);">ปกติ</span>';
            return '<tr style="border-bottom:1px solid var(--border); vertical-align:middle;">' +
                '<td style="padding:10px 8px;"><strong>' + escapeHtmlStr(r.username || 'Unknown') + '</strong><br><span style="font-size:11px; color:var(--text-muted);">ID: ' + escapeHtmlStr(r.accountId) + '</span></td>' +
                '<td style="padding:10px 8px;">' + escapeHtmlStr(r.ownerId) + '</td>' +
                '<td style="padding:10px 8px;">' + escapeHtmlStr(r.channelId) + '</td>' +
                '<td style="padding:10px 8px;">' + lastTime + '</td>' +
                '<td style="padding:10px 8px; color:var(--blue2);">' + nextTime + '</td>' +
                '<td style="padding:10px 8px;">' + errorText + '</td>' +
                '<td style="padding:10px 8px; text-align:center;"><button type="button" class="btn btn-sm btn-danger" data-id="' + escapeHtmlStr(r._id) + '" onclick="deleteScheduledRunner(this.dataset.id)">🛑 ลบ</button></td>' +
            '</tr>';
        }).join('');
    } catch (e) {
        document.getElementById('scheduledRunnersBody').innerHTML = '<tr><td colspan="7" style="padding:16px; text-align:center; color:var(--red2);">⚠️ ดึงข้อมูล Auto Daily ไม่สำเร็จ: ' + escapeHtmlStr(e.message) + '</td></tr>';
    }
}

async function deleteScheduledRunner(id) {
    if (!confirm('ต้องการลบและหยุด Auto Daily บัญชีนี้ใช่หรือไม่?')) return;
    try {
        const res = await fetch('/api/quest-scheduled/' + id, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            loadScheduledRunners();
        } else {
            alert('ลบไม่สำเร็จ: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('เกิดข้อผิดพลาด: ' + err.message);
    }
}

loadQuestLogs();
loadScheduledRunners();
dashboardInterval(loadQuestLogs, 5000);
dashboardInterval(loadScheduledRunners, 10000);
</script>`);
}

module.exports = {
    registerViewRoutes,
    escapeHtml,
    BASE_CSS,
    _test: {
        pageApproved
    }
};
