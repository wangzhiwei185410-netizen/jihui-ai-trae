/**
 * 极绘AI · Cloudflare Pages 反向代理
 *
 * 链路：浏览器 → https://jihui-ai-trae.pages.dev → Cloudflare Tunnel → 服务器 127.0.0.1:80
 * 走隧道的原因：腾讯云对未备案域名的 80 端口请求做 EdgeOne 拦截，直连反代不可行。
 *
 * 部署位置：仓库根目录 functions/[[path]].js
 * 只做请求转发与必要响应头修正，不改源站任何代码、配置、数据。
 */

// 隧道地址（quick tunnel，进程重启后会变；变了只改这一行）
const ORIGIN = 'https://preston-checklist-wedding-voip.trycloudflare.com';

// TRAE 内置浏览器打开应用时是 iframe，源站默认禁止被嵌套，这里放开。
// 不需要被内嵌时改 false，立即恢复源站的严格限制。
const ALLOW_IFRAME_EMBED = true;

const HOP_BY_HOP = ['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];

export async function onRequest({ request }) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  // 只有本站自己被允许跨域，其它站点一律拿不到读取权限
  const corsOk = origin === url.origin;

  // TRAE 端内新窗口占位页：宿主只放行 http(s) 新窗口，about:blank 会被拒；
  // 端内注入脚本把 window.open('about:blank') 改成打开这个同源空白页，
  // 应用随后会用它自己的票据把该窗口导航到真实地址。不经过源站。
  if (request.method === 'GET' && url.pathname === '/__jh_blank') {
    return new Response(BLANK_PAGE_HTML, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // 标记：这是 TRAE 端内弹出的独立窗口（随后会导航到骨架编辑器等页面），
        // 用于给该窗口的骨架编辑器页补一段「引导只看一次」的脚本。普通浏览器不会带这个 Cookie。
        'set-cookie': 'jh_trae_popup=1; Path=/; Max-Age=600; SameSite=Lax; Secure; HttpOnly',
      },
    });
  }

  // 对话出图卡片 ↔ 已登录主界面 的同源桥页（pages.dev 源）：只做 BroadcastChannel 转发，不落任何数据。
  // 被 MCP 出图卡片以隐藏 iframe 加载；同源（pages.dev）才能与主界面 iframe 用 BroadcastChannel 通信。
  if (request.method === 'GET' && url.pathname === '/__jh_agent_bridge.html') {
    return new Response(BRIDGE_PAGE_HTML, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  if (request.method === 'OPTIONS') {
    const headers = new Headers();
    if (corsOk) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Credentials', 'true');
      headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      headers.set('Access-Control-Allow-Headers', request.headers.get('Access-Control-Request-Headers') || 'content-type, authorization');
      headers.set('Access-Control-Max-Age', '86400');
      headers.set('vary', 'Origin');
    }
    return new Response(null, { status: 204, headers });
  }

  // ---- 组装回源请求头 ----
  const headers = new Headers();
  // 端内取结果图专用：带 X-Jh-Follow: 1 时由本函数服务端跟随源站 302（COS/CDN 签名直链），
  // 避免浏览器跨域跟随重定向时被 CORS 拦截（卡片沙箱无法显示 → 主界面取不到图字节）。
  const followRedirect = request.headers.get('x-jh-follow') === '1';
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (key === 'host' || key.startsWith('cf-') || HOP_BY_HOP.includes(key)) continue;
    if (key === 'x-forwarded-for' || key === 'x-forwarded-proto' || key === 'x-forwarded-host' || key === 'x-real-ip') continue;
    if (key === 'origin' || key === 'referer' || key === 'x-jh-follow') continue;
    headers.set(name, value);
  }
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('X-Forwarded-Host', url.host);
  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) headers.set('X-Forwarded-For', clientIp);

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

  let upstream;
  try {
    upstream = await fetch(ORIGIN + url.pathname + url.search, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: followRedirect ? 'follow' : 'manual',
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ code: 502, message: '反代无法连接源站', detail: String((err && err.message) || err) }),
      { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } }
    );
  }

  // ---- 组装回给浏览器的响应头 ----
  const out = new Headers(upstream.headers);
  for (const h of HOP_BY_HOP) out.delete(h);

  if (ALLOW_IFRAME_EMBED) {
    out.delete('x-frame-options');
    const csp = out.get('content-security-policy');
    if (csp && /frame-ancestors/i.test(csp)) {
      out.set('content-security-policy', csp.replace(/frame-ancestors[^;]*;?/gi, 'frame-ancestors *;'));
    }
  }

  // Set-Cookie：去掉源站 Domain（否则浏览器不认 pages.dev 的 Cookie），补 Secure
  rewriteSetCookie(out, upstream);

  // 3xx 跳转地址里的隧道域名换成 pages.dev
  const location = out.get('location');
  if (location && location.startsWith(ORIGIN)) {
    out.set('location', url.origin + location.slice(ORIGIN.length));
  }

  if (corsOk) {
    out.set('Access-Control-Allow-Origin', origin);
    out.set('Access-Control-Allow-Credentials', 'true');
    const vary = out.get('vary');
    if (!vary) out.set('vary', 'Origin');
    else if (!/\borigin\b/i.test(vary)) out.set('vary', vary + ', Origin');
  } else {
    out.delete('access-control-allow-origin');
    out.delete('access-control-allow-credentials');
  }

  // 端内（TRAE 沙箱 iframe）每次打开都会得到一份全新的浏览器存储，本地「已看过」标记
  // 永远不存在，导致协议确认 / 新手引导等一次性弹窗每次登录都弹。仅在 iframe 打开 HTML
  // 页面时注入一小段脚本，把这些弹窗在端内默认视为已看过；普通浏览器顶层访问完全不注入。
  const isHtml = (out.get('content-type') || '').toLowerCase().includes('text/html');
  const embedded = isEmbeddedIframe(request);
  if (request.method === 'GET' && isHtml && embedded) {
    const html = await upstream.text();
    const next = injectAfterCharset(html, EMBED_FLAG_SCRIPT + AGENT_BRIDGE_SCRIPT);
    // 注入后内容与原响应不再一致：去掉压缩/长度/校验相关响应头
    out.delete('content-encoding');
    out.delete('content-length');
    out.delete('etag');
    return new Response(next, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out,
    });
  }

  // TRAE 端内独立弹窗里的轻量化骨架系统（/skeleton-editor）与谈单库（/present、/present/*）
  // （由 /__jh_blank 跳转而来，带 jh_trae_popup Cookie）：
  // 这些新窗口一律不再展示首次登录的协议/提示弹窗与引导教程（在应用脚本执行前直接标记已看过）。
  const fromTraePopup = /(?:^|;\s*)jh_trae_popup=1(?:;|$)/.test(request.headers.get('cookie') || '');
  const isTraePopupPath =
    url.pathname === '/skeleton-editor' ||
    url.pathname === '/present' ||
    url.pathname.startsWith('/present/');
  if (request.method === 'GET' && isHtml && !embedded && fromTraePopup && isTraePopupPath) {
    const html = await upstream.text();
    const next = injectAfterCharset(html, POPUP_NO_ONBOARD_SCRIPT);
    out.delete('content-encoding');
    out.delete('content-length');
    out.delete('etag');
    return new Response(next, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out,
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}

/**
 * 把注入脚本插到 <meta charset> 之后（紧跟 charset，避免影响编码识别）。
 * 位置必须早于页面自己的 CSP meta：CSP meta 只对其后面解析的内容生效，
 * 脚本先执行、再解析到 CSP，因此不会被 script-src 拦。
 */
function injectAfterCharset(html, script) {
  const charset = html.match(/<meta[^>]+charset[^>]*>/i);
  if (charset) return html.replace(charset[0], charset[0] + script);
  return html.replace(/<head[^>]*>/i, (tag) => tag + script);
}

/**
 * 判断请求是否来自 TRAE 端内沙箱 iframe。
 * Chromium 的 Fetch Metadata 头：iframe 导航为 sec-fetch-dest=iframe；
 * 兼容参考头：referer 里出现 trae-mcp-app（部分环境会带）。
 */
function isEmbeddedIframe(request) {
  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  const referer = request.headers.get('referer') || '';
  return dest === 'iframe' || /trae-mcp-app/i.test(referer);
}

/**
 * 端内 iframe 注入脚本：
 * 1) 这些「已看过」标记放行一次性的协议确认 / 引导教程弹窗；
 * 2) window.open('about:blank') 改成打开同源空白页 /__jh_blank：
 *    TRAE 宿主只放行 http(s) 新窗口，about:blank 会被拒（导致骨架编辑器 / 谈单库 / 方案册
 *    退回同标签跳转）；换成 https 占位页后宿主放行，应用随后会用票据把该窗口导航到真实地址。
 * 只覆盖上述行为，其余 localStorage / window.open 行为不受影响。
 */
const EMBED_FLAG_SCRIPT = `<script>(function(){try{
if(window.__jhEmbedPatched)return;window.__jhEmbedPatched=true;
// 跨窗口共享的「首次登录弹窗已展示」标记（Cookie，有效期 1 年）：
// - 完全没有该 Cookie：说明是本设备第一次登录极绘AI → 本次允许正常展示协议/引导/规则弹窗，并写入 Cookie；
// - 已有该 Cookie：以后任何一次登录都直接跳过/压制这些一次性弹窗与引导。
var seen=false;try{seen=/(?:^|;\\s*)jh_first_login_seen=1(?:;|$)/.test(document.cookie);}catch(e){}
if(!seen){try{document.cookie='jh_first_login_seen=1; Path=/; Max-Age=31536000; SameSite=None; Secure';}catch(e){}}
if(seen){
var exact={ve_agreement_version:'2099-12-31',ve_onboarding_done:'true','ai-compliance-notice-seen':'1','jihui_welcome_seen_v1':'1','prompt-factory-guide-read':'true','jh_skeleton_tour_v1':'1'};
var prefixes=['create_primary_guide_seen_v1_','jihui_beta_round2_welcome_v2_'];
var get=Storage.prototype.getItem;
Storage.prototype.getItem=function(k){if(typeof k==='string'){if(Object.prototype.hasOwnProperty.call(exact,k))return exact[k];for(var i=0;i<prefixes.length;i++){if(k.indexOf(prefixes[i])===0)return '1';}}return get.apply(this,arguments);};
for(var key in exact){try{localStorage.setItem(key,exact[key]);}catch(e){}}
}
var RT='jihui_refresh_token';
function readCK(){try{var cs=String(document.cookie||'').split(';');for(var i=0;i<cs.length;i++){var p=cs[i].trim();if(p.indexOf('jh_rt=')===0)return decodeURIComponent(p.slice(6))||'';}}catch(e){}return '';}
function writeCK(v){try{if(v)document.cookie='jh_rt='+encodeURIComponent(v)+'; Path=/; Max-Age=604800; SameSite=None; Secure';else document.cookie='jh_rt=; Path=/; Max-Age=0; SameSite=None; Secure';}catch(e){}}
function writeLS(v){try{if(v)localStorage.setItem('jh_rt_backup',v);else localStorage.removeItem('jh_rt_backup');}catch(e){}}
var setI=Storage.prototype.setItem,remI=Storage.prototype.removeItem;
Storage.prototype.setItem=function(k,v){var r=setI.apply(this,arguments);try{if(k===RT){var ss=false;try{ss=(this===sessionStorage);}catch(e){}if(ss){var s=String(v||'');if(s){writeCK(s);writeLS(s);}}}}catch(e){}return r;};
Storage.prototype.removeItem=function(k){var r=remI.apply(this,arguments);try{if(k===RT){var ss=false;try{ss=(this===sessionStorage);}catch(e){}if(ss){writeCK('');writeLS('');}}}catch(e){}return r;};
try{
var curRT=sessionStorage.getItem(RT);
if(!curRT){var bk=readCK();if(!bk)bk=localStorage.getItem('jh_rt_backup')||'';if(bk){setI.call(sessionStorage,RT,bk);writeCK(bk);}}
else{writeCK(curRT);writeLS(curRT);}
}catch(e){}
var open=window.open;
window.open=function(u,t,f){try{var s=(u==null?'':String(u)).trim().toLowerCase();if(s===''||s==='about:blank'){var sw=(window.screen&&window.screen.availWidth)||1280,sh=(window.screen&&window.screen.availHeight)||800;var ff='width='+sw+',height='+sh+',left=0,top=0,resizable=yes';var w=open.call(window,window.location.origin+'/__jh_blank',t||'_blank',ff);try{if(w){w.moveTo(0,0);w.resizeTo(sw,sh);}}catch(e){}return w;}}catch(e){}return open.apply(window,arguments);};
// 端内窄栏（手机布局）下源站隐藏了顶部 Header，谈单库入口随 Header 一起不可见；
// 这里补一个轻量悬浮入口，点击后同标签进入 /present 谈单库首页（与移动端同标签进入语义一致）。
function jhPresentEntry(){try{
  if(document.getElementById('jh-present-entry'))return;
  var p=location.pathname;
  if(p.indexOf('/present')===0||p.indexOf('/skeleton-editor')===0||p.indexOf('/admin')===0)return;
  if(window.innerWidth>=768||!document.body)return;
  var b=document.createElement('button');
  b.id='jh-present-entry';b.type='button';b.setAttribute('aria-label','打开谈单库');
  b.innerHTML='<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/></svg><span>谈单库</span>';
  b.style.cssText='position:fixed;left:14px;bottom:calc(66px + env(safe-area-inset-bottom, 0px));z-index:45;display:flex;align-items:center;gap:6px;height:38px;padding:0 15px;border:0;border-radius:999px;background:linear-gradient(135deg,#5B9BFF 0%,#4E73F6 45%,#7A5CF0 100%);color:#fff;font:600 13px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;letter-spacing:0.02em;box-shadow:0 6px 18px rgba(56,96,220,0.38);cursor:pointer;';
  b.onclick=function(){try{window.location.assign('/present');}catch(e){location.href='/present';}};
  document.body.appendChild(b);
}catch(e){}}
jhPresentEntry();
setInterval(function(){try{
  var b=document.getElementById('jh-present-entry');
  var p=location.pathname;
  var should=p.indexOf('/present')!==0&&p.indexOf('/skeleton-editor')!==0&&p.indexOf('/admin')!==0&&window.innerWidth<768;
  if(should){if(!b)jhPresentEntry();}else if(b&&b.parentNode){b.parentNode.removeChild(b);}
}catch(e){}},900);
}catch(e){}})();<\/script>`;

// /__jh_blank 同源占位页（供端内 window.open 的新窗口先落地，随后被应用导航到真实地址）
const BLANK_PAGE_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>极绘AI 加载中…</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0b0d;color:#8b93a7;font:14px system-ui,sans-serif}</style></head><body>正在打开极绘AI…</body></html>';

// 对话出图卡片 ↔ 已登录主界面 的同源桥页（pages.dev 源）：只做任务提交与进度轮询，不落任何数据。
// 被卡片以隐藏 iframe 加载。宿主给卡片与主界面的是两个不同源沙箱，浏览器按顶级站点分区后
// BroadcastChannel 互不可见，所以改走 pages.dev 同源的 /__trae_mcp/__relay/* 临时中继。
const BRIDGE_PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>bridge</title></head><body><script>(function(){
try{
var RELAY='/__trae_mcp/__relay';
var cur=null,timer=null,lastSig='',lastSubmit='',hintShown=false;
function toCard(d){try{d.__jh=1;d.from='exec';window.parent.postMessage(d,'*');}catch(e){}}
function stopPoll(){if(timer){clearInterval(timer);timer=null;}cur=null;}
function beginPoll(jobId,attempt){
  stopPoll();cur={jobId:jobId,attempt:attempt||1};lastSig='';hintShown=false;
  var started=Date.now();
  timer=setInterval(function(){
    var c=cur;if(!c)return;
    fetch(RELAY+'/status?jobId='+encodeURIComponent(c.jobId)).then(function(r){return r.json();}).then(function(res){
      var s=res&&res.status;
      if(s&&(s.attempt||1)===(c.attempt||1)){
        var sig=[s.type,s.status||'',s.percent||0,s.message||''].join('|');
        if(sig!==lastSig||s.type==='done'||s.type==='error'){
          lastSig=sig;toCard(s);
          if(s.type==='done'||s.type==='error')stopPoll();
        }
      }else if(!hintShown&&Date.now()-started>12000){
        hintShown=true;
        toCard({type:'progress',jobId:c.jobId,percent:8,message:'正在等待极绘AI 主界面接收任务…（请确认右侧栏已打开极绘AI 主界面）'});
      }
    }).catch(function(){});
  },800);
}
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;if(!d||d.__jh!==1||d.from!=='card')return;
  if(d.type==='ping'){toCard({type:'alive',hasToken:true});return;}
  if(d.type==='job'){
    var job=d.job||{};var jid=String(job.id||'');if(!jid)return;
    var att=job.attempt||1;var sig=jid+'@'+att;
    if(sig===lastSubmit&&cur&&cur.jobId===jid&&(cur.attempt||1)===att)return;
    lastSubmit=sig;
    fetch(RELAY+'/job',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({job:job})}).then(function(r){return r.json();}).then(function(res){
      if(!res||!res.ok){toCard({type:'error',jobId:jid,message:'提交任务失败（'+(res&&res.error||'未知错误')+'）'});return;}
      beginPoll(jid,att);
      toCard({type:'progress',jobId:jid,percent:6,message:'正在连接极绘AI 主界面…'});
    }).catch(function(){toCard({type:'error',jobId:jid,message:'提交任务失败（网络异常），请稍后重试'});});
  }
});
}catch(e){}
})();<\/script></body></html>`;

/**
 * 端内主界面执行器：让「TRAE 对话里 Agent 的 generate_image 出图任务」在已登录的主界面 iframe 里执行。
 *
 * 链路：工具卡片（sandbox）→ 桥页(iframe, pages.dev) → POST /__trae_mcp/__relay/job → 本脚本（已登录主界面 iframe）轮询取出 → POST /__trae_mcp/__relay/status → 卡片展示
 *   - 登录凭据：只在本页内存里旁路记录页面自身 fetch 发出的 Bearer 令牌，不落地、不外传；
 *   - 出图请求：直接调极绘AI 本身的公开接口（上传 → 创建 → 轮询），与页面手动出图同一套；
 *   - 按 jobId 去重，避免卡片重发导致重复扣积分。
 */
const AGENT_BRIDGE_SCRIPT = `<script>(function(){try{
if(window.__jhAgentBC)return;window.__jhAgentBC=true;
var RELAY='/__trae_mcp/__relay';
var tk=null,fp=null;
if(typeof window.fetch==='function'&&!window.__jhTokenHook){
  window.__jhTokenHook=true;
  var origFetch=window.fetch;
  window.fetch=function(input,init){
    try{
      var h=init&&init.headers,a=null,f=null;
      if(h){
        if(typeof h.get==='function'){a=h.get('Authorization')||h.get('authorization');f=h.get('X-Device-Fingerprint')||h.get('x-device-fingerprint');}
        else if(Array.isArray(h)){for(var i=0;i<h.length;i++){var kn=String(h[i][0]).toLowerCase();if(kn==='authorization')a=h[i][1];else if(kn==='x-device-fingerprint')f=h[i][1];}}
        else{a=h.Authorization||h.authorization||null;f=h['X-Device-Fingerprint']||h['x-device-fingerprint']||null;}
      }
      if(typeof a==='string'){var m=/^Bearer\\s+(\\S+)/i.exec(a);if(m)tk=m[1];}
      if(typeof f==='string'&&f)fp=f;
    }catch(e){}
    return origFetch.apply(this,arguments);
  };
}
function curFp(){
  try{var s=sessionStorage.getItem('device_fingerprint');if(s)return s;}catch(e){}
  return fp;
}
function post(o){try{o.__jh=1;o.from='exec';fetch(RELAY+'/status',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).catch(function(){});}catch(e){}}
function errMsg(e){return(e&&e.message)?e.message:String(e||'未知错误');}
function abs(u){if(!u)return u;var s=String(u);if(/^https?:\\/\\//i.test(s)||s.indexOf('data:')===0)return s;return location.origin+(s.charAt(0)==='/'?'':'/')+s;}
function api(p,opts){
  opts=opts||{};
  var h={};var src=opts.headers||{};for(var k in src){h[k]=src[k];}
  if(tk)h['Authorization']='Bearer '+tk;
  var f=curFp();if(f)h['X-Device-Fingerprint']=f;
  if(String(opts.method||'GET').toUpperCase()!=='GET')h['X-Requested-With']='XMLHttpRequest';
  var cfg={method:opts.method||'GET',headers:h,credentials:'include'};
  if(opts.body!==undefined)cfg.body=opts.body;
  return fetch(p,cfg).then(function(r){
    return r.text().then(function(t){
      var j=null;try{j=t?JSON.parse(t):{};}catch(e){j={code:r.status,message:'响应解析失败（HTTP '+r.status+'）'};}
      var codeNum=Number(j&&j.code);
      if(!r.ok||(isFinite(codeNum)&&codeNum>=400)||j===null){var err=new Error((j&&j.message)||('请求失败（HTTP '+r.status+'）'));err.code=(j&&j.code)||r.status;throw err;}
      return j;
    });
  });
}
function b64ToBytes(b64){
  var s=String(b64||'');var i=s.indexOf(',');if(s.indexOf('data:')===0&&i>0)s=s.slice(i+1);
  s=s.replace(/\\s+/g,'');
  var bin=atob(s);var n=bin.length;var u=new Uint8Array(n);for(var x=0;x<n;x++)u[x]=bin.charCodeAt(x);return u;
}
function mimeOf(b64){var m=/^data:([^;,]+)/i.exec(String(b64||''));return m?m[1].toLowerCase():'image/png';}
function uploadData(raw,nameBase){
  if(!raw)return Promise.reject(new Error('缺少图片数据'));
  var mime=mimeOf(raw);
  var ext=mime.indexOf('jpeg')>=0||mime.indexOf('jpg')>=0?'jpg':(mime.indexOf('webp')>=0?'webp':'png');
  var bytes;try{bytes=b64ToBytes(raw);}catch(e1){return Promise.reject(new Error('图片 base64 解码失败'));}
  if(!bytes.length)return Promise.reject(new Error('图片为空'));
  if(bytes.length>10*1024*1024)return Promise.reject(new Error('图片超过 10MB 上限'));
  var blob=new Blob([bytes],{type:'image/'+(ext==='jpg'?'jpeg':ext)});
  var fd=new FormData();fd.append('file',blob,nameBase+'.'+ext);fd.append('extension',ext);fd.append('dir','source');
  return api('/api/generation/upload',{method:'POST',body:fd}).then(function(up){
    var d=up&&up.data||{};
    if(!d.url)throw new Error('图片上传失败：接口未返回地址');
    return d.url;
  });
}
/* 卡片沙箱（trae-mcp-app://）里 <img> 请求无法携带登录 Cookie/Authorization，直接给图片地址会一直加载失败。
   这里在主界面用已登录会话把结果图（优先 1280 预览变体）取回并转成 data URL 随任务结果回传卡片显示。 */
function readBlobDataUrl(b){
  return new Promise(function(resolve){
    try{
      var fr=new FileReader();
      fr.onload=function(){resolve(String(fr.result||''));};
      fr.onerror=function(){resolve('');};
      fr.readAsDataURL(b);
    }catch(e){resolve('');}
  });
}
/** 结果图传给卡片前先压成 ≤960px JPEG：避免大图 base64 在慢链路上传/下载超时，也让卡片秒显示 */
function shrinkImageData(dataUrl){
  return new Promise(function(resolve){
    try{
      if(typeof Image==='undefined'||typeof document==='undefined'||typeof document.createElement!=='function'){resolve('');return;}
      var img=new Image();
      img.onload=function(){
        try{
          var w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
          if(!w||!h){resolve('');return;}
          var maxSide=960;
          var scale=Math.min(1,maxSide/Math.max(w,h));
          var cw=Math.max(1,Math.round(w*scale)),ch=Math.max(1,Math.round(h*scale));
          var c=document.createElement('canvas');c.width=cw;c.height=ch;
          var g=c.getContext('2d');g.fillStyle='#ffffff';g.fillRect(0,0,cw,ch);g.drawImage(img,0,0,cw,ch);
          var out=c.toDataURL('image/jpeg',0.82);
          if(out&&out.indexOf('data:image/jpeg')===0&&out.length<dataUrl.length){resolve(out);return;}
          resolve('');
        }catch(e){resolve('');}
      };
      img.onerror=function(){resolve('');};
      img.src=dataUrl;
    }catch(e){resolve('');}
  });
}
function tryFetchImage(url,extra){
  var h={};if(tk)h['Authorization']='Bearer '+tk;var f0=curFp();if(f0)h['X-Device-Fingerprint']=f0;
  if(extra)for(var k in extra){if(Object.prototype.hasOwnProperty.call(extra,k))h[k]=extra[k];}
  return fetch(url,{method:'GET',headers:h,credentials:'include'}).then(function(r){
    if(!r)return {err:'no_resp'};
    if(!r.ok)return {err:'http'+r.status};
    var ct='';try{ct=String((r.headers&&r.headers.get&&r.headers.get('content-type'))||'');}catch(e){}
    var lct=ct.toLowerCase();
    if(lct&&lct.indexOf('image/')<0&&lct.indexOf('octet-stream')<0)return {err:'ct_'+(lct.split(';')[0]||'x').slice(0,24)};
    return r.blob().then(function(b){
      if(!b||!b.size)return {err:'empty'};
      if(b.size>14*1024*1024)return {err:'big'};
      return {blob:b};
    });
  }).catch(function(){return {err:'net'};});
}
/* 卡片沙箱（trae-mcp-app://）里 <img> 请求无法携带登录 Cookie/Authorization，直接给图片地址会一直加载失败。
   这里在主界面用已登录会话把结果图取回 → 缩到 ≤960px JPEG → data URL 随任务结果回传卡片显示。
   取图优先走本域代理并带 X-Jh-Follow:1，由 Pages Function 服务端跟随源站 302（COS/CDN 签名直链），
   规避浏览器跨域跟随重定向的 CORS 拦截；失败自动回退其它地址并记录 imageNote 供排查。 */
function grabImage(res){
  var imgs=(res&&Array.isArray(res.images))?res.images:[];
  var list=[];
  function add(u){if(u&&typeof u==='string'&&u.indexOf('data:image/')!==0&&list.indexOf(u)<0)list.push(u);}
  function addApi(u){
    if(!u)return;
    if(u.indexOf('/api/generation/')>=0||u.indexOf('/api/project/assets/')>=0){
      if(u.indexOf('variant=')<0)u+=(u.indexOf('?')>=0?'&':'?')+'variant=preview';
      add(u);
    }
  }
  var first=(res&&res.previewUrl)||'';
  if(first&&first.indexOf('data:image/')===0){res.imageData=first;res.imageNote='inline';return Promise.resolve(res);}
  addApi(first);
  if(first)add(first);
  for(var i=0;i<imgs.length&&i<3;i++)addApi(imgs[i]);
  if(!list.length)return Promise.resolve(res);
  var idx=0,notes=[];
  function next(){
    if(idx>=list.length){res.imageNote=notes.join(',').slice(0,180)||'nodata';return Promise.resolve(res);}
    var url=list[idx++];
    var isOwn=String(url).indexOf(location.origin)===0;
    var tries=isOwn&&url.indexOf('/api/')>=0?[{'X-Jh-Follow':'1'},null]:[null];
    var p=Promise.resolve(null);
    for(var ti=0;ti<tries.length;ti++){
      (function(extra){
        p=p.then(function(cur){
          if(cur&&cur.blob)return cur;
          return tryFetchImage(url,extra).then(function(r){
            if(r&&r.blob)return r;
            if(r&&r.err&&notes.indexOf(r.err)<0)notes.push(r.err);
            return null;
          });
        });
      })(tries[ti]);
    }
    return p.then(function(r){
      if(!r||!r.blob)return next();
      return readBlobDataUrl(r.blob).then(function(dd){
        if(dd.indexOf('data:image/')!==0){if(notes.indexOf('read')<0)notes.push('read');return next();}
        return shrinkImageData(dd).then(function(cmp){
          var out=cmp||dd;
          if(out.length>8*1024*1024){if(notes.indexOf('bigdata')<0)notes.push('bigdata');return next();}
          res.imageData=out;
          res.imageNote=cmp?'ok_c':'ok_raw';
          return res;
        });
      });
    });
  }
  return next().catch(function(){return res;});
}
function poll(id,prog,pts){
  var started=Date.now();var last=-1;
  return new Promise(function(resolve,reject){
    function tick(){
      if(Date.now()-started>6*60*1000){return reject(new Error('出图超时（6 分钟未完成），可稍后在极绘AI「我的作品」查看'));}
      api('/api/generation/status/'+encodeURIComponent(id),{}).then(function(r){
        var d=r&&r.data||{};
        var st=String(d.status||'');
        if(st==='success'||st==='completed'){
          var imgs=[];if(Array.isArray(d.images)){for(var i=0;i<d.images.length;i++){var it=d.images[i];if(it&&it.imageUrl)imgs.push(it.imageUrl);}}
          if(!imgs.length&&d.imageUrl)imgs.push(d.imageUrl);
          var pv=d.previewUrl||('/api/generation/'+encodeURIComponent(id)+'/preview');
          var doneRes={id:id,previewUrl:abs(pv),images:imgs.map(abs),pointsCost:(d.pointsCost!=null?d.pointsCost:pts)};
          grabImage(doneRes).then(function(rr){resolve(rr);});
          return;
        }
        if(st==='failed'||st==='cancelled'||st==='timeout'){return reject(new Error(d.errorMessage||('出图失败（'+st+'）')));}
        var pct=typeof d.progress==='number'?d.progress:0;
        var p=st==='processing'?Math.max(35,Math.min(95,pct||40)):(st==='pending'?22:30);
        if(p!==last){last=p;prog(st||'processing',p,st==='processing'?('正在生成效果图'+(pct?(' '+pct+'%'):'')+'…'):'排队中…');}
        setTimeout(tick,1800);
      },function(){setTimeout(tick,2500);});
    }
    setTimeout(tick,500);
  });
}
function run(job,att){
  var jid=String(job.id||'');
  function prog(st,pct,msg){post({type:'progress',jobId:jid,attempt:att,status:st,percent:pct||0,message:msg||''});}
  return new Promise(function(resolve,reject){
    if(!tk){var e0=new Error('极绘AI 未登录或登录已失效，请先在主界面登录');e0.code='NO_AUTH';return reject(e0);}
    var kind=String(job.kind||'generate');
    /* 谈单库：列出项目（等价谈单库首页 GET /api/skeleton/present-library） */
    if(kind==='present_list'){
      api('/api/skeleton/present-library?page=1&pageSize=50',{}).then(function(r){
        var d=r&&r.data||{};
        var ps=Array.isArray(d.projects)?d.projects:[];
        var lg=Array.isArray(d.legacy)?d.legacy:[];
        resolve({data:{
          total:typeof d.total==='number'?d.total:ps.length,
          projects:ps.map(function(p){return {project_id:p.projectId,name:p.name,plan_set_key:p.planSetKey,version_count:p.versionCount,space_count:p.spaceCount,latest_at:p.latestAt,status:p.status};}),
          legacy:lg.map(function(p){return {plan_set_key:p.planSetKey,version_count:p.versionCount,latest_at:p.latestAt,legacy:true};})
        }});
      },function(e){reject(e);});
      return;
    }
    /* 谈单库：开始讲解（等价点击项目卡「开始讲解」：申请一次性票据 → 新窗口打开 /present 全屏演示） */
    if(kind==='present_start'){
      var pProjectId=String(job.project_id||'').trim();
      var pPlanSetKey=String(job.plan_set_key||'').trim();
      var pSpaceId=String(job.space_id||'').trim();
      if(!pProjectId&&!pPlanSetKey){return reject(new Error('缺少 project_id 或 plan_set_key'));}
      var targetP;
      if(!pPlanSetKey&&pProjectId){
        targetP=api('/api/skeleton/present-library?page=1&pageSize=200',{}).then(function(r){
          var d=r&&r.data||{};
          var ps=Array.isArray(d.projects)?d.projects:[];
          for(var pi=0;pi<ps.length;pi++){
            if(ps[pi].projectId===pProjectId)return {projectId:pProjectId,planSetKey:ps[pi].planSetKey,name:ps[pi].name||''};
          }
          throw new Error('谈单库中未找到该项目（project_id='+pProjectId+'），请重新调用 list_present_projects 确认');
        });
      }else{
        targetP=Promise.resolve({projectId:pProjectId,planSetKey:pPlanSetKey,name:''});
      }
      var win=null;
      try{win=window.open('about:blank','_blank');}catch(e0){win=null;}
      if(win){try{win.sessionStorage.removeItem('jihui_refresh_token');}catch(e1){}}
      targetP.then(function(t){
        prog('opening',40,'正在打开谈单演示…');
        if(!pSpaceId){
          try{var lastRaw=localStorage.getItem('jh_present_last_'+t.planSetKey);if(lastRaw){var lastObj=JSON.parse(lastRaw);if(lastObj&&typeof lastObj.s==='string')pSpaceId=lastObj.s;}}catch(e2){}
        }
        function buildQ(){var q='set='+encodeURIComponent(t.planSetKey);if(t.projectId)q+='&project='+encodeURIComponent(t.projectId);if(pSpaceId)q+='&space='+encodeURIComponent(pSpaceId);return q;}
        return api('/api/skeleton-editor/ticket',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(tr){
          var ticket=tr&&tr.data&&tr.data.ticket;
          if(!ticket)throw new Error('演示凭证签发失败，请稍后重试');
          var url=location.origin+'/present?'+buildQ()+'#ticket='+encodeURIComponent(ticket);
          if(win){
            try{win.location.replace(url);return {mode:'new_window',project_id:t.projectId||null,plan_set_key:t.planSetKey,name:t.name||null};}catch(e3){}
          }
          try{location.assign(location.origin+'/present?'+buildQ());}catch(e4){}
          return {mode:'same_tab',project_id:t.projectId||null,plan_set_key:t.planSetKey,name:t.name||null};
        });
      }).then(function(res){resolve({data:res});},function(e5){try{if(win&&!win.closed)win.close();}catch(e6){}reject(e5);});
      return;
    }
    var sceneId=String(job.scene_id||'').trim();
    var imgRaw=String(job.image_base64||'').trim();
    var extraPrompt=job.prompt?String(job.prompt).trim():'';
    var previewTid=String(job.preview_template_id||'').trim();
    var mode=job.generation_mode==='skeleton'?'skeleton':'creative';
    var ft=mode==='skeleton'?String(job.function_type||'basic'):'basic';
    var refRaw=String(job.ref_image_base64||'').trim();
    var maskRaw=String(job.mask_image_base64||'').trim();
    var area=String(job.material_replace_mode||'').trim();
    if(!sceneId)return reject(new Error('缺少场景模板 scene_id'));
    if(!imgRaw)return reject(new Error('缺少参考图片'));
    if(mode==='skeleton'&&ft==='style_transfer'&&!refRaw)return reject(new Error('缺少风格参考图'));
    if(mode==='skeleton'&&(ft==='material_replace'||ft==='furniture_inlay')){
      if(!refRaw)return reject(new Error('缺少参考素材图'));
      if(!maskRaw)return reject(new Error('缺少区域选区掩码'));
      if(!area)return reject(new Error('缺少区域类别'));
    }
    function loadPreviewPrompt(tid,extra){
      return api('/api/prompt-templates/'+encodeURIComponent(tid),{}).then(function(r){
        var t=r&&r.data||{};
        var base=String(t.content||'').trim();
        if(!base)throw new Error('场景效果预览提示词为空或不可用，请重新调用 get_scene_preview 选择提示词');
        var full=extra?(base+'\\n'+extra):base;
        return full.slice(0,9000);
      });
    }
    if(previewTid)prog('preview',3,'正在加载场景效果预览提示词…');
    var promptP=previewTid?loadPreviewPrompt(previewTid,extraPrompt):Promise.resolve(extraPrompt);
    promptP.then(function(prompt){
      var baseUrl='',refUrl='',maskUrl='';
      prog('uploading',5,'正在上传参考图…');
      return uploadData(imgRaw,'agent').then(function(u){
        baseUrl=u;
        if(!refRaw)return null;
        prog('uploading',8,'正在上传参考素材图…');
        return uploadData(refRaw,'agent-ref').then(function(ru){
          refUrl=ru;
          if(!maskRaw)return null;
          prog('uploading',11,'正在上传选区掩码…');
          return uploadData(maskRaw,'agent-mask').then(function(mu){maskUrl=mu;});
        });
      }).then(function(){
        prog('creating',15,'正在创建出图任务…');
        var body={sceneId:sceneId,imageUrl:baseUrl,generationMode:mode};
        if(prompt)body.prompt=prompt;
        if(mode==='skeleton'){
          if(ft==='style_transfer'){body.styleRefUrl=refUrl;}
          else if(ft==='material_replace'||ft==='furniture_inlay'){body.materialReplaceMode=area;body.materialRefUrl=refUrl;body.materialMaskImageUrl=maskUrl;}
        }
        return api('/api/generation/create',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      }).then(function(created){
        var cd=created&&created.data||{};
        var g=cd.generation||{};
        var id=g.id||null;
        if(!id)throw new Error('创建任务失败：接口未返回任务 ID');
        var pts=(cd.pointsCost!=null?cd.pointsCost:(g.pointsCost!=null?g.pointsCost:null));
        prog('pending',22,'已进入出图队列…'+(pts!=null?('（预计消耗 '+pts+' 积分）'):''));
        return poll(id,prog,pts);
      });
    }).then(function(res){resolve(res);},function(e){reject(e);});
  });
}
var seen={};var running=false;
function handleJob(job){
  var jid=String(job&&job.id||'');var att=Number(job&&job.attempt)||1;
  if(!jid)return;
  var key=jid+'@'+att;
  if(seen[key])return;
  seen[key]=1;
  if(running){post({type:'error',jobId:jid,attempt:att,message:'上一条出图任务还在进行中，请等它完成后再试'});return;}
  running=true;
  run(job,att).then(function(res){running=false;var o={type:'done',jobId:jid,attempt:att};for(var k in res)o[k]=res[k];post(o);},function(e){running=false;post({type:'error',jobId:jid,attempt:att,code:(e&&e.code)||'FAIL',message:errMsg(e)});});
}
function pollJob(){
  try{
    if(document.hidden)return;
    fetch(RELAY+'/job',{method:'GET'}).then(function(r){return r.json();}).then(function(j){var job=j&&j.job;if(job)handleJob(job);}).catch(function(){});
  }catch(e){}
}
setInterval(pollJob,1200);setTimeout(pollJob,200);
}catch(e){}})();<\/script>`;

// 轻量化骨架系统（/skeleton-editor）与谈单库（/present*）在 TRAE 端内弹出的新窗口专用：
// 新窗口的 localStorage / sessionStorage 是全新的，应用会误以为又是「首次登录」而再次弹出
// 协议确认、AI 合规提示、欢迎/新手引导、骨架新手引导教程。这里在应用脚本执行前把这些
// 一次性标记直接置为「已看过」，使新窗口完全不出现任何首次登录类弹窗与引导。
// 普通浏览器（无 jh_trae_popup Cookie）不注入，行为不变。
const POPUP_NO_ONBOARD_SCRIPT = `<script>(function(){try{
try{document.cookie='jh_first_login_seen=1; Path=/; Max-Age=31536000; SameSite=None; Secure';}catch(e){}
if(window.__jhPopupPatched)return;window.__jhPopupPatched=true;
var exact={ve_agreement_version:'2099-12-31',ve_onboarding_done:'true','ai-compliance-notice-seen':'1','jihui_welcome_seen_v1':'1','prompt-factory-guide-read':'true','jh_skeleton_tour_v1':'1'};
var prefixes=['create_primary_guide_seen_v1_','jihui_beta_round2_welcome_v2_'];
var get=Storage.prototype.getItem;
Storage.prototype.getItem=function(k){if(typeof k==='string'){if(Object.prototype.hasOwnProperty.call(exact,k))return exact[k];for(var i=0;i<prefixes.length;i++){if(k.indexOf(prefixes[i])===0)return '1';}}return get.apply(this,arguments);};
for(var key in exact){try{localStorage.setItem(key,exact[key]);}catch(e){}}
}catch(e){}})();<\/script>`;

function rewriteSetCookie(out, upstream) {
  let cookies = [];
  if (typeof upstream.headers.getSetCookie === 'function') {
    cookies = upstream.headers.getSetCookie();
  } else {
    const raw = upstream.headers.get('set-cookie');
    if (raw) cookies = [raw];
  }
  if (!cookies.length) return;

  out.delete('set-cookie');
  for (const cookie of cookies) {
    // Cookie 名：第一个 '=' 之前的内容
    const name = cookie.split('=')[0].trim();
    // 端内页面是跨站 iframe：SameSite=Lax 的私有图片凭证 Cookie 不会被 <img> 请求携带，
    // 历史作品图 / 出图结果图会被当成匿名请求 403。只对 image_access_token 这一个
    // Cookie 改为 SameSite=None（必须配 Secure），其余（如 refresh_token）保持 Lax 不动。
    const isImageCookie = name.toLowerCase() === 'image_access_token';
    let value = cookie.replace(/;\s*domain=[^;]*/gi, '').replace(/;\s*secure\b/gi, '');
    if (isImageCookie) value = value.replace(/;\s*samesite=[^;]*/gi, '');
    if (!/;\s*path=/i.test(value)) value += '; Path=/';
    if (isImageCookie) value += '; SameSite=None';
    value += '; Secure';
    out.append('Set-Cookie', value);
  }
}
