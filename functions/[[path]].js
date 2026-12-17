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
// 端内（TRAE 沙箱 iframe）的协议确认 / 新手引导 / AI 提示等一次性弹窗一律隐藏（「该功能先隐藏」）：
// 端内 iframe 每次打开都是新存储，且第三方 Cookie 可能被拦截，无法靠本地标记记「已看过」，
// 因此只要运行在本注入环境（仅端内 iframe 会注入）就直接把「已看过」标记全部置为已读。
// 普通浏览器顶层访问不会注入本脚本，不受影响。
var exact={ve_agreement_version:'2099-12-31',ve_onboarding_done:'true','ai-compliance-notice-seen':'1','jihui_welcome_seen_v1':'1','prompt-factory-guide-read':'true','jh_skeleton_tour_v1':'1'};
var prefixes=['create_primary_guide_seen_v1_','jihui_beta_round2_welcome_v2_'];
var get=Storage.prototype.getItem;
Storage.prototype.getItem=function(k){if(typeof k==='string'){if(Object.prototype.hasOwnProperty.call(exact,k))return exact[k];for(var i=0;i<prefixes.length;i++){if(k.indexOf(prefixes[i])===0)return '1';}}return get.apply(this,arguments);};
for(var key in exact){try{localStorage.setItem(key,exact[key]);}catch(e){}}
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
var RELAY='https://jihui-ai-trae.pages.dev/__trae_mcp/__relay';
var cur=null,timer=null,lastSig='',lastSubmit='',hintShown=false;
function toCard(d){try{d.__jh=1;d.from='exec';window.parent.postMessage(d,'*');}catch(e){}}
function stopPoll(){if(timer){clearInterval(timer);timer=null;}cur=null;}
function checkAlive(){
  fetch(RELAY+'/heartbeat').then(function(r){return r.json();}).then(function(h){toCard({type:'alive',hasToken:true,alive:!!(h&&h.alive)});}).catch(function(){toCard({type:'alive',hasToken:true,alive:false});});
}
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
      }else if(!hintShown&&Date.now()-started>9000){
        hintShown=true;
        toCard({type:'progress',jobId:c.jobId,percent:8,message:'正在等待极绘AI 主界面接收任务…（请确认右侧栏已打开极绘AI 主界面）'});
      }
    }).catch(function(){});
  },450);
}
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;if(!d||d.__jh!==1||d.from!=='card')return;
  if(d.type==='ping'){checkAlive();return;}
  if(d.type==='job'){
    var job=d.job||{};var jid=String(job.id||'');if(!jid)return;
    var att=job.attempt||1;var sig=jid+'@'+att;
    if(!d.resend&&sig===lastSubmit&&cur&&cur.jobId===jid&&(cur.attempt||1)===att)return;
    lastSubmit=sig;
    fetch(RELAY+'/job',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({job:job})}).then(function(r){return r.json();}).then(function(res){
      if(!res||!res.ok){toCard({type:'error',jobId:jid,message:'提交任务失败（'+(res&&res.error||'未知错误')+'）'});return;}
      if(!cur||cur.jobId!==jid||(cur.attempt||1)!==att){
        beginPoll(jid,att);
        toCard({type:'progress',jobId:jid,percent:6,message:'正在提交出图任务…'});
      }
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
      var h=(init&&init.headers)||((input&&typeof input!=='string'&&input.headers)||null),a=null,f=null;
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
function apiOnce(p,opts){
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
      if(!r.ok||(isFinite(codeNum)&&codeNum>=400)||j===null){var err=new Error((j&&j.message)||('请求失败（HTTP '+r.status+'）'));err.code=(j&&j.code)||r.status;err.status=r.status;throw err;}
      return j;
    });
  });
}
function is401(e){return !!e&&(e.status===401||e.code===401||e.code==='UNAUTHORIZED'||e.code==='TOKEN_EXPIRED');}
/* 令牌恰好到期时：复用本标签页 refresh token 走应用同一套 /api/auth/refresh 静默续期
   （不会让用户重新登录/验证，也不改变应用登录态；新 refresh token 回写本标签页 sessionStorage） */
function refreshSession(){
  return new Promise(function(resolve){
    try{
      var rt=null;try{rt=sessionStorage.getItem('jihui_refresh_token');}catch(e0){}
      if(!rt){resolve(false);return;}
      fetch('/api/auth/refresh',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({refreshToken:rt})}).then(function(r){
        if(!r.ok){resolve(false);return;}
        r.json().then(function(j){
          var d=j&&j.data||{};
          if(d.token){
            tk=d.token;
            try{if(d.refreshToken)sessionStorage.setItem('jihui_refresh_token',d.refreshToken);}catch(e1){}
            resolve(true);
          }else resolve(false);
        }).catch(function(){resolve(false);});
      }).catch(function(){resolve(false);});
    }catch(e){resolve(false);}
  });
}
function withTimeout(promise,ms,msg){
  return new Promise(function(resolve,reject){
    var done=false;
    var timer=setTimeout(function(){
      if(done)return;done=true;
      var e=new Error(msg||'请求超时，请重试');e.code='TIMEOUT';reject(e);
    },ms);
    promise.then(function(v){if(done)return;done=true;clearTimeout(timer);resolve(v);},function(e){if(done)return;done=true;clearTimeout(timer);reject(e);});
  });
}
function api(p,opts){
  opts=opts||{};
  var core=apiOnce(p,opts).catch(function(e){
    if(!is401(e))throw e;
    // 先等 250ms：应用自身的并发请求通常会触发自动刷新并把新令牌带到 fetch 头上
    return new Promise(function(r){setTimeout(r,250);}).then(function(){
      return apiOnce(p,opts).catch(function(e2){
        if(!is401(e2))throw e2;
        return refreshSession().then(function(ok){
          if(!ok)throw e2;
          return apiOnce(p,opts);
        });
      });
    });
  });
  // 任何接口调用都不允许无限挂起：超时即失败并释放任务锁，避免主界面执行器被卡死
  return withTimeout(core,(opts&&opts.timeout)||25000,'接口请求超时（'+(Math.round(((opts&&opts.timeout)||25000)/1000))+' 秒无响应），请重试本次操作');
}
/* 主界面已登录、但本帧还没捕获到 Bearer（如刚刷新、页面还没发起带鉴权的请求）时：
   等页面自己的请求把令牌带出来，不额外做登录校验/不让用户重复登录 */
function ensureTk(){
  if(tk)return Promise.resolve(true);
  return new Promise(function(resolve){
    var t0=Date.now();
    (function tick(){
      if(tk){resolve(true);return;}
      if(Date.now()-t0>2500){resolve(false);return;}
      setTimeout(tick,60);
    })();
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
  return api('/api/generation/upload',{method:'POST',body:fd,timeout:60000}).then(function(up){
    var d=up&&up.data||{};
    if(!d.url)throw new Error('图片上传失败：接口未返回地址');
    return d.url;
  });
}
/* 卡片沙箱（trae-mcp-app://）里 <img> 请求无法携带登录 Cookie/Authorization，直接给图片地址会一直加载失败。
   这里在主界面用已登录会话把结果图（优先 1280 预览变体）取回并转成 data URL 随任务结果回传卡片显示。 */
function readBlobDataUrl(b){
  return new Promise(function(resolve){
    var done=false;
    function fin(v){if(done)return;done=true;resolve(v||'');}
    try{
      var fr=new FileReader();
      fr.onload=function(){fin(String(fr.result||''));};
      fr.onerror=function(){fin('');};
      fr.readAsDataURL(b);
      setTimeout(function(){fin('');},8000);
    }catch(e){fin('');}
  });
}
/** 结果图传给卡片前先压成 ≤900px JPEG：避免大图 base64 在慢链路上传/下载超时，也让卡片秒显示 */
function shrinkImageData(dataUrl){
  return new Promise(function(resolve){
    var done=false;
    function fin(v){if(done)return;done=true;resolve(v||'');}
    try{
      if(typeof Image==='undefined'||typeof document==='undefined'||typeof document.createElement!=='function'){fin('');return;}
      var img=new Image();
      img.onload=function(){
        try{
          var w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
          if(!w||!h){fin('');return;}
          var maxSide=900;
          var scale=Math.min(1,maxSide/Math.max(w,h));
          var cw=Math.max(1,Math.round(w*scale)),ch=Math.max(1,Math.round(h*scale));
          var c=document.createElement('canvas');c.width=cw;c.height=ch;
          var g=c.getContext('2d');g.fillStyle='#ffffff';g.fillRect(0,0,cw,ch);g.drawImage(img,0,0,cw,ch);
          var out=c.toDataURL('image/jpeg',0.8);
          if(out&&out.indexOf('data:image/jpeg')===0&&(out.length<dataUrl.length||out.length<=400*1024)){fin(out);return;}
          fin('');
        }catch(e){fin('');}
      };
      img.onerror=function(){fin('');};
      img.src=dataUrl;
      // 解码/编码异常挂起时兜底，避免主界面执行器 running 一直卡住
      setTimeout(function(){fin('');},12000);
    }catch(e){fin('');}
  });
}
/* 所有取图/外部素材请求都必须带超时：一旦挂起会占住主界面执行器的任务锁（running=true）导致后续任务全被拒 */
function fetchWithTimeout(url,opts,ms){
  var ctrl=null;try{if(typeof AbortController!=='undefined')ctrl=new AbortController();}catch(e){}
  var o=opts||{};
  if(ctrl)o.signal=ctrl.signal;
  return new Promise(function(resolve,reject){
    var done=false;
    var timer=setTimeout(function(){
      if(done)return;done=true;
      try{if(ctrl)ctrl.abort();}catch(e){}
      reject(new Error('timeout'));
    },ms||12000);
    fetch(url,o).then(function(r){if(done)return;done=true;clearTimeout(timer);resolve(r);},function(e){if(done)return;done=true;clearTimeout(timer);reject(e);});
  });
}
function tryFetchImage(url,extra){
  var h={};if(tk)h['Authorization']='Bearer '+tk;var f0=curFp();if(f0)h['X-Device-Fingerprint']=f0;
  if(extra)for(var k in extra){if(Object.prototype.hasOwnProperty.call(extra,k))h[k]=extra[k];}
  return fetchWithTimeout(url,{method:'GET',headers:h,credentials:'include'},12000).then(function(r){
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
/* ===== 3D 空间骨架（/skeleton-editor）Agent 能力：在主界面里驱动原有按钮完成，不改源站 ===== */
var SK_LAST_KEY='jihui:skeleton:last-project';
var SK_PHASES=[['正在导出线稿','exporting'],['正在上传线稿','uploading'],['正在校验积分','precheck'],['正在提交生成任务','submitting'],['正在生成，请稍候','polling'],['部分机位生成完成','partial'],['生成完成','done'],['生成失败','failed']];
function skSleep(ms){return new Promise(function(r){setTimeout(r,ms);});}
function skWait(fn,timeout,interval){return new Promise(function(resolve){var t0=Date.now();function tick(){var v=null;try{v=fn();}catch(e){}if(v){resolve(v);return;}if(Date.now()-t0>=timeout){resolve(null);return;}setTimeout(tick,interval||70);}tick();});}
function skVisible(el){try{if(!el)return false;if(el.isConnected===false)return false;if(typeof el.getBoundingClientRect==='function'){var r=el.getBoundingClientRect();if(!r||r.width<=0||r.height<=0)return false;}if(window.getComputedStyle){var cs=window.getComputedStyle(el);if(cs&&(cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0'))return false;}return true;}catch(e){return false;}}
function skButtons(){var out=[];try{var l=document.querySelectorAll('button');for(var i=0;i<l.length;i++)out.push(l[i]);}catch(e){}return out;}
function skNorm(s){return String(s||'').replace(/[\\s\\u3000]+/g,' ').trim();}
function skBtn(text,exact){var bs=skButtons();for(var i=0;i<bs.length;i++){var t=skNorm(bs[i].textContent);if(exact?t===text:t.indexOf(text)>=0){if(skVisible(bs[i]))return bs[i];}}return null;}
function skAria(label){var bs=skButtons();for(var i=0;i<bs.length;i++){try{if(bs[i].getAttribute('aria-label')===label&&skVisible(bs[i]))return bs[i];}catch(e){}}return null;}
function skClick(el){try{if(!el)return false;el.click();return true;}catch(e){return false;}}
function skBodyText(){try{return String((document.body&&document.body.innerText)||'');}catch(e){return '';}}
function skPath(){try{return String(location.pathname||'');}catch(e){return '';}}
function skLast(){try{return sessionStorage.getItem(SK_LAST_KEY)||'';}catch(e){return '';}}
function skSetLast(id){try{if(id)sessionStorage.setItem(SK_LAST_KEY,id);else sessionStorage.removeItem(SK_LAST_KEY);}catch(e){}}
function skNameInput(){try{return document.querySelector('input[aria-label="骨架项目名称"]');}catch(e){return null;}}
function skEditorReady(){if(skPath().indexOf('/skeleton-editor')!==0)return false;if(!skNameInput()&&!skAria('保存骨架'))return false;if(skBodyText().indexOf('正在读取骨架项目')>=0)return false;return true;}
function skFetchProject(id){return api('/api/skeleton/projects/'+encodeURIComponent(id),{}).then(function(r){var p=r&&r.data&&r.data.project;if(!p)throw new Error('读取骨架项目失败');return p;});}
function skListProjects(){return api('/api/skeleton/projects',{}).then(function(r){return (r&&r.data&&Array.isArray(r.data.projects))?r.data.projects:[];});}
function skSwitchProject(projectId){
  return skListProjects().then(function(projects){
    var target=null;for(var i=0;i<projects.length;i++){if(projects[i].id===projectId){target=projects[i];break;}}
    if(!target)throw new Error('未找到指定的骨架项目（'+projectId+'），请先调用 list_skeleton_projects 查看可用项目');
    var name=String(target.name||'');
    if(skBodyText().indexOf('我的骨架项目')<0){var openBtn=skAria('项目与模板');if(openBtn)skClick(openBtn);}
    return skWait(function(){return skBodyText().indexOf('我的骨架项目')>=0?true:null;},5000,80).then(function(ok){
      if(!ok)throw new Error('未能打开项目列表，无法切换到骨架项目「'+(name||projectId)+'」');
      return skWait(function(){
        var bs=skButtons();
        for(var k=0;k<bs.length;k++){
          var t=skNorm(bs[k].textContent);
          if(name&&t.indexOf(name)>=0&&t.indexOf('个机位')>=0&&skVisible(bs[k]))return bs[k];
        }
        return null;
      },5000,80);
    }).then(function(row){
      if(!row)throw new Error('项目列表中未找到骨架项目「'+(name||projectId)+'」');
      skClick(row);
      return skWait(function(){return skLast()===projectId?true:null;},8000,70);
    }).then(function(ok){if(!ok)throw new Error('切换到骨架项目「'+(name||projectId)+'」超时');return {ok:true};});
  }).catch(function(e){return {ok:false,error:errMsg(e)};});
}
function skEnsureEditor(projectId){
  return new Promise(function(resolve){
    function done(ok,error){resolve({ok:ok,error:error||''});}
    if(skEditorReady()){
      if(!projectId||skLast()===projectId){done(true);return;}
      skSwitchProject(projectId).then(function(r){done(r.ok,r.error);});
      return;
    }
    if(projectId)skSetLast(projectId);
    try{
      window.history.pushState({},'','/skeleton-editor');
      window.dispatchEvent(new Event('popstate'));
    }catch(e){
      try{window.dispatchEvent(new PopStateEvent('popstate'));}catch(e2){}
    }
    skWait(skEditorReady,30000,110).then(function(ok){
      if(!ok){done(false,'未能打开 3D 空间骨架编辑器，请确认右侧栏极绘AI 主界面已加载完成并重试');return;}
      if(projectId){
        skWait(function(){return skLast()===projectId?true:null;},6000,70).then(function(got){
          if(got){done(true);return;}
          skSwitchProject(projectId).then(function(r){done(r.ok,r.error);});
        });
      }else done(true);
    });
  });
}
function skCloseLinkModal(timeout){
  return skWait(function(){var b=skBtn('暂不关联',true);return b||null;},timeout||700,70).then(function(b){if(b){skClick(b);return true;}return false;});
}
function skOpenLibrary(){
  var t=skBodyText();
  if(t.indexOf('我的骨架项目')>=0&&(skBtn('空白户型框架',true)||skBtn('方案户型框架',true)))return Promise.resolve(true);
  var b=skAria('项目与模板');
  if(b)skClick(b);
  return skWait(function(){return (skBtn('空白户型框架',true)||skBtn('方案户型框架',true))?true:null;},6000,80).then(function(ok){return !!ok;});
}
function skChooseMode(mode){
  var b=skBtn(mode==='layer'?'方案户型框架':'空白户型框架',true);
  if(!b)return false;
  skClick(b);
  return true;
}
function skFeedDxf(job){
  return new Promise(function(resolve,reject){
    try{
      var input=document.querySelector('input[type="file"][accept=".dxf"]');
      if(!input)throw new Error('未找到 DXF 文件选择控件');
      var bytes;
      if(job.dxf_base64){bytes=b64ToBytes(job.dxf_base64);}
      else if(job.dxf_text){var txt=String(job.dxf_text);if(typeof TextEncoder!=='undefined'){bytes=new TextEncoder().encode(txt);}else{bytes=new Uint8Array(txt.length);for(var i=0;i<txt.length;i++)bytes[i]=txt.charCodeAt(i)&255;}}
      else throw new Error('缺少 DXF 内容');
      if(!bytes||!bytes.length)throw new Error('DXF 内容为空');
      var name=job.file_name?String(job.file_name):'plan.dxf';
      var file=null;
      try{file=new File([bytes],name,{type:'application/dxf'});}catch(e1){try{file=new Blob([bytes],{type:'application/dxf'});}catch(e2){file=null;}}
      if(!file)throw new Error('无法构造 DXF 文件对象');
      var setOk=false;
      try{var dt=new DataTransfer();dt.items.add(file);input.files=dt.files;setOk=true;}catch(e3){}
      if(!setOk){try{Object.defineProperty(input,'files',{value:[file],configurable:true});}catch(e4){}}
      try{input.dispatchEvent(new Event('input',{bubbles:true}));}catch(e5){}
      try{input.dispatchEvent(new Event('change',{bubbles:true}));}catch(e6){}
      resolve(true);
    }catch(e){reject(e);}
  });
}
function skFindDxfErr(){
  try{
    var nodes=document.querySelectorAll('p,span,div');
    for(var i=0;i<nodes.length;i++){
      var el=nodes[i];
      if(el.children&&el.children.length>0)continue;
      if(!skVisible(el))continue;
      var t=skNorm(el.textContent);
      if(!t||t.length>220)continue;
      if(t.indexOf('DXF')>=0&&/(失败|不能|超过|仅支持|为空|无效|错误|不支持|未找到|另存为|非 ASCII)/.test(t))return t;
      if(/^(解析失败|导入失败|图纸解析失败|读取失败|文件解析|未识别到可用墙体)/.test(t))return t;
      if(/^(文件|图纸).{0,12}(为空|过大|无法|失败|异常|不支持)/.test(t))return t;
    }
  }catch(e){}
  return '';
}
function skSaveAndFetch(){
  return skWait(function(){var b=skAria('保存骨架');return b||null;},5000,70).then(function(btn){
    if(btn&&!btn.disabled)skClick(btn);
    // 等出现「保存中」态（通常 <80ms）；按钮没进入保存态时最多等 350ms 再继续，避免固定空等
    var t0=Date.now();
    return new Promise(function(resolve){
      (function chk(){
        var bb=skAria('保存骨架');
        var saving=!!bb&&(bb.disabled||/保存中|正在保存/.test(String((bb.getAttribute&&bb.getAttribute('title'))||'')));
        if(saving||Date.now()-t0>350){resolve(true);return;}
        setTimeout(chk,40);
      })();
    });
  }).then(function(){
    return skWait(function(){
      var b=skAria('保存骨架');
      if(!b)return true;
      if(b.disabled)return null;
      var ti=String((b.getAttribute&&b.getAttribute('title'))||'');
      if(ti.indexOf('保存中')>=0||ti.indexOf('正在保存')>=0)return null;
      return true;
    },20000,70);
  }).then(function(){
    if(skBodyText().indexOf('保存失败')>=0)throw new Error('骨架保存失败，请稍后在编辑器重试');
    return skWait(function(){var id=skLast();return id||null;},8000,70);
  }).then(function(id){
    if(!id)throw new Error('骨架保存后未取得项目 ID，请在编辑器确认是否已保存');
    return skFetchProject(id);
  }).then(function(p){
    var sd=p.skeletonData||{};var vp=Array.isArray(p.viewpoints)?p.viewpoints:[];
    return {id:p.id,name:p.name||'',walls:Array.isArray(sd.walls)?sd.walls.length:0,openings:Array.isArray(sd.openings)?sd.openings.length:0,rooms:Array.isArray(sd.rooms)?sd.rooms.length:0,viewpoints:vp.length};
  });
}
function skFindDock(labels){
  try{
    var navs=document.querySelectorAll('nav');
    for(var i=0;i<navs.length;i++){
      var al=String((navs[i].getAttribute&&navs[i].getAttribute('aria-label'))||'');
      if(al.indexOf('右侧功能图标栏')>=0){
        var bs=navs[i].querySelectorAll('button');
        for(var j=0;j<bs.length;j++){
          var a2=String((bs[j].getAttribute&&bs[j].getAttribute('aria-label'))||'');
          for(var m=0;m<labels.length;m++){if(a2===labels[m]&&skVisible(bs[j]))return bs[j];}
        }
      }
    }
  }catch(e){}
  for(var n=0;n<labels.length;n++){var b=skAria(labels[n]);if(b)return b;}
  return null;
}
function skOpenSection(dockLabels,probeFn){
  if(probeFn())return Promise.resolve(true);
  var b=skFindDock(dockLabels);
  if(b)skClick(b);
  return skWait(function(){return probeFn()?true:null;},5000,80).then(function(ok){
    if(ok)return true;
    var b2=skFindDock(dockLabels);
    if(b2)skClick(b2);
    return skWait(function(){return probeFn()?true:null;},4000,80).then(function(ok2){return !!ok2;});
  });
}
function skFindCameraNotice(){
  try{
    var leaves=document.querySelectorAll('span');
    for(var i=0;i<leaves.length;i++){
      var el=leaves[i];
      if(el.children&&el.children.length>0)continue;
      if(!skVisible(el))continue;
      var t=skNorm(el.textContent);
      if(/^已识别\\s*\\d+\\s*个空间[，,]\\s*成功生成\\s*\\d+\\s*个机位/.test(t))return {tone:'success',text:t};
    }
    var divs=document.querySelectorAll('div');
    for(var j=0;j<divs.length;j++){
      var d=divs[j];
      var st=d.getAttribute?String(d.getAttribute('style')||''):'';
      if(/239,\\s*68,\\s*68/.test(st)){
        var tx=skNorm(d.textContent);
        if(tx&&tx.length>4&&tx.length<200&&skVisible(d)&&tx.indexOf('已识别')<0)return {tone:'error',text:tx};
      }
    }
  }catch(e){}
  return null;
}
function skFindSuiteButton(){
  var bs=skButtons();
  for(var i=0;i<bs.length;i++){
    var t=skNorm(bs[i].textContent);
    if((t.indexOf('生成全屋成套方案')===0||t.indexOf('生成选中')===0)&&skVisible(bs[i]))return bs[i];
  }
  return null;
}
function skFindPhaseText(){
  var txt=skBodyText();
  for(var i=0;i<SK_PHASES.length;i++){
    if(txt.indexOf(SK_PHASES[i][0])>=0){
      var ph=SK_PHASES[i][1];
      return {phase:ph,label:SK_PHASES[i][0],busy:(ph==='exporting'||ph==='uploading'||ph==='precheck'||ph==='submitting'||ph==='polling')};
    }
  }
  return null;
}
function skFindGenErr(){
  var txt=skBodyText();
  var pats=['积分不足','余额不足','空间一致性校验未通过','线稿导出/上传失败','场景配置未加载完成','请先勾选需要生成的机位','全部机位提交失败','3D 视口未就绪','3D 视图尚未就绪','检测到软装植入与其他功能叠加','请先保存','当前权益单批最多','当前暂未开放','任务提交失败','全部机位生成失败','请先添加房间'];
  for(var i=0;i<pats.length;i++){
    var p=pats[i];var at=txt.indexOf(p);
    if(at>=0){var seg=txt.slice(Math.max(0,at-6),at+70);return skNorm(seg);}
  }
  return '';
}
function skRunImport(job,prog){
  var mode=job.mode==='layer'?'layer':'blank';
  var targetId=String(job.skeleton_project_id||'').trim();
  var modeLabel=mode==='layer'?'方案户型框架':'空白户型框架';
  return skEnsureEditor(targetId).then(function(st){
    if(!st.ok)throw new Error(st.error);
    prog('opening',15,'已打开 3D 空间骨架编辑器…');
    return skCloseLinkModal(0);
  }).then(function(){
    return skOpenLibrary();
  }).then(function(ok){
    if(!ok)throw new Error('未能打开骨架编辑器的「项目与模板」面板');
    if(!skChooseMode(mode))throw new Error('未找到 DXF 导入模式按钮（空白户型框架 / 方案户型框架），请确认当前账号已开通 DXF 导入');
    prog('parsing',30,'正在用「'+modeLabel+'」解析 DXF…');
    return skFeedDxf(job);
  }).then(function(){
    return skWait(function(){
      var err=skFindDxfErr();if(err)return {err:err};
      var b=skBtn('导入并替换',true);if(b)return {btn:b};
      return null;
    },60000,120);
  }).then(function(r){
    if(!r)throw new Error('DXF 解析超时：请确认文件为 ASCII DXF、不超过 10MB，且当前账号已开通 DXF 导入');
    if(r.err)throw new Error(r.err);
    var b=r.btn;
    if(b.disabled){
      var t=skBodyText();
      if(t.indexOf('待确认图层')>=0)throw new Error('方案户型框架检测到待确认图层：请在骨架编辑器手动确认图层归类后再导入');
      throw new Error('DXF 解析结果为空或无法导入（未识别到可用墙体），请检查图纸图层或换一种户型框架模式重试');
    }
    prog('importing',60,'正在导入并替换当前骨架…');
    skClick(b);
    return skWait(function(){
      if(skBtn('保留手动标记',true)||skBtn('按图纸覆盖',true))return true;
      return null;
    },1200,70).then(function(hasDlg){
      if(hasDlg){var pick=skBtn('保留手动标记',true)||skBtn('按图纸覆盖',true);skClick(pick);}
      return skWait(function(){
        var err=skFindDxfErr();if(err)return {err:err};
        if(!skBtn('导入并替换',true))return {ok:true};
        return null;
      },90000,120);
    });
  }).then(function(r){
    if(!r)throw new Error('DXF 导入超时：解析可能仍在进行，请稍后在 3D 空间骨架查看结果');
    if(r.err)throw new Error(r.err);
    return skSleep(100).then(function(){return skCloseLinkModal(2500);});
  }).then(function(){
    prog('saving',85,'正在保存骨架项目…');
    return skSaveAndFetch();
  }).then(function(info){
    return {data:{project_id:info.id,name:info.name,walls:info.walls,openings:info.openings,rooms:info.rooms,viewpoints:info.viewpoints}};
  });
}
function skRunCameras(job,prog){
  var targetId=String(job.skeleton_project_id||'').trim();
  var mode=job.mode==='replace'?'replace':'append';
  return skEnsureEditor(targetId).then(function(st){
    if(!st.ok)throw new Error(st.error);
    var id=skLast();
    if(!id)throw new Error('当前骨架尚未保存：请先导入 DXF 或指定一个已保存的骨架项目');
    prog('opening',20,'正在打开「机位管理」面板…');
    return skCloseLinkModal(0);
  }).then(function(){
    return skOpenSection(['机位','机位管理'],function(){
      return skBtn('一键生成全屋机位',true)||skBtn('正在识别户型空间',false)||skBtn('追加生成',false)||skBtn('覆盖原有',false)||skFindCameraNotice();
    });
  }).then(function(ok){
    if(!ok)throw new Error('未能打开「机位管理」面板，请确认当前在 3D 空间骨架编辑器页面');
    var b=skBtn('一键生成全屋机位',true);
    if(!b){
      if(skBtn('正在识别户型空间',false))throw new Error('当前正在进行机位识别，请稍后再试');
      throw new Error('未找到「一键生成全屋机位」按钮（可能当前权益或页面状态不支持）');
    }
    if(b.disabled)throw new Error('「一键生成全屋机位」当前不可用，请稍后重试');
    prog('generating',40,'正在一键识别户型并生成全屋机位…');
    skClick(b);
    return skWait(function(){
      if(skBtn('追加生成',false)||skBtn('覆盖原有',false))return true;
      if(skBtn('正在识别户型空间',false))return true;
      return null;
    },2500,70).then(function(){
      var ap=skBtn('追加生成',false),rp=skBtn('覆盖原有',false);
      if(ap||rp){
        var pick=(mode==='replace'&&rp)?rp:(ap||rp);
        prog('generating',50,mode==='replace'?'正在覆盖生成全屋机位…':'正在追加生成全屋机位…');
        skClick(pick);
      }
      return skSleep(120).then(function(){
        return skWait(function(){
          var n=skFindCameraNotice();if(n)return n;
          return null;
        },32000,100);
      });
    });
  }).then(function(n){
    if(!n)throw new Error('一键生成全屋机位超时：请稍后在「机位管理」查看结果');
    if(n.tone==='error'||n.text.indexOf('已识别')<0)throw new Error(n.text||'一键生成全屋机位失败');
    var spaces=0,vps=0;
    var m=/已识别\\s*(\\d+)\\s*个空间[，,]?\\s*成功生成\\s*(\\d+)\\s*个机位/.exec(n.text);
    if(m){spaces=parseInt(m[1],10)||0;vps=parseInt(m[2],10)||0;}
    prog('saving',88,'机位已生成，正在保存骨架…');
    return skSaveAndFetch().then(function(info){
      return {data:{project_id:info.id,name:info.name,space_count:spaces,viewpoint_count:vps,total_viewpoints:info.viewpoints,message:n.text,mode:mode}};
    });
  });
}
function skRunSuite(job,prog){
  var targetId=String(job.skeleton_project_id||'').trim();
  var projName='';
  return skEnsureEditor(targetId).then(function(st){
    if(!st.ok)throw new Error(st.error);
    var id=skLast();
    if(!id)throw new Error('当前骨架尚未保存：请先导入 DXF / 保存骨架，或指定已有骨架项目');
    return skFetchProject(id).then(function(p){
      var sd=p.skeletonData||{};var vps=Array.isArray(p.viewpoints)?p.viewpoints:[];
      projName=p.name||'';
      if(!(Array.isArray(sd.walls)&&sd.walls.length))throw new Error('当前骨架还没有墙体：请先导入 DXF 户型');
      if(!vps.length)throw new Error('当前骨架还没有机位：请先调用 generate_all_cameras 一键生成全屋机位，再生成全屋成套方案');
      return {id:id,vps:vps.length};
    });
  }).then(function(info){
    prog('opening',15,'正在打开「生成」面板…');
    return skCloseLinkModal(0).then(function(){return info;});
  }).then(function(info){
    return skWait(function(){var cv=document.querySelector('canvas');return cv?true:null;},8000,80).then(function(){return skSleep(1200);}).then(function(){return info;});
  }).then(function(info){
    return skOpenSection(['生成'],function(){return skFindSuiteButton()||skFindPhaseText();}).then(function(ok){
      if(!ok)throw new Error('未能打开「生成」面板，请确认当前在 3D 空间骨架编辑器页面');
      return info;
    });
  }).then(function(info){
    var ph0=skFindPhaseText();
    if(ph0&&ph0.busy)throw new Error('当前已有生成任务在进行中（'+ph0.label+'），请等待完成后再试');
    var selAll=skBtn('全选',true);
    if(selAll&&skVisible(selAll))skClick(selAll);
    return skSleep(150).then(function(){
      var btn=skFindSuiteButton();
      if(!btn)throw new Error('未找到「生成全屋成套方案」按钮（可能当前页面状态或权益不支持）');
      if(btn.disabled){
        var t=skBodyText();
        if(t.indexOf('当前权益单批最多')>=0)throw new Error('已选机位超过当前权益单批上限，请减少勾选数量后再试');
        throw new Error('「生成全屋成套方案」按钮当前不可用（可能未勾选机位或正在生成中）');
      }
      prog('submitting',35,'正在提交生成全屋成套方案…');
      try{
        var bt=skNorm(btn.textContent);
        var mm=/[（(](\\d+)\\s*个空间/.exec(bt)||/生成选中\\s*(\\d+)/.exec(bt);
        if(mm){var cc=parseInt(mm[1],10);if(cc>0)info.vps=cc;}
      }catch(e0){}
      skClick(btn);
      var start=Date.now();var sawBusy=false;
      return new Promise(function(resolve,reject){
        function tick(){
          var ph=skFindPhaseText();
          if(ph){
            if(ph.phase==='failed'){
              var em=skFindGenErr();
              reject(new Error(em||'生成全屋成套方案失败，请查看骨架编辑器的生成面板提示'));return;
            }
            if(ph.phase==='polling'||ph.phase==='done'||ph.phase==='partial'){
              resolve({phase:ph.phase,label:ph.label,count:info.vps,info:info});return;
            }
            sawBusy=true;
            prog('generating',60,ph.label);
          }else{
            var err=skFindGenErr();
            if(err){reject(new Error(err));return;}
          }
          if(Date.now()-start>38000){
            resolve({phase:sawBusy?'submitting':'submitted',label:sawBusy?'正在提交/生成中…':'已提交',count:info.vps,info:info,late:true});return;
          }
          setTimeout(tick,150);
        }
        setTimeout(tick,500);
      });
    });
  }).then(function(r){
    return {data:{project_id:r.info.id,name:projName,phase:r.phase,phase_label:r.label,count:r.count}};
  });
}
function poll(id,prog,pts){
  var started=Date.now();var last=-1;var ticks=0;
  return new Promise(function(resolve,reject){
    function tick(){
      if(Date.now()-started>6*60*1000){return reject(new Error('出图超时（6 分钟未完成），可稍后在极绘AI「我的作品」查看'));}
      ticks++;
      api('/api/generation/status/'+encodeURIComponent(id),{}).then(function(r){
        var d=r&&r.data||{};
        var st=String(d.status||'');
        if(st==='success'||st==='completed'){
          var imgs=[];
          if(Array.isArray(d.images)){for(var i=0;i<d.images.length;i++){var it=d.images[i];var u=typeof it==='string'?it:(it&&(it.imageUrl||it.url||it.previewUrl));if(u)imgs.push(u);}}
          if(!imgs.length){var one=d.imageUrl||d.resultUrl||d.outputUrl;if(one)imgs.push(one);}
          var pv=d.previewUrl||('/api/generation/'+encodeURIComponent(id)+'/preview');
          var doneRes={id:id,previewUrl:abs(pv),images:imgs.map(abs),pointsCost:(d.pointsCost!=null?d.pointsCost:pts)};
          grabImage(doneRes).then(function(rr){resolve(rr);});
          return;
        }
        if(st==='failed'||st==='cancelled'||st==='timeout'){return reject(new Error(d.errorMessage||('出图失败（'+st+'）')));}
        var pct=typeof d.progress==='number'?d.progress:0;
        var p=st==='processing'?Math.max(35,Math.min(95,pct||40)):(st==='pending'?22:(st==='queued'?18:30));
        if(p!==last){last=p;prog(st||'processing',p,st==='processing'?('正在生成效果图'+(pct?(' '+pct+'%'):'')+'…'):'排队中…');}
        // 前 20 秒 0.8s 轮询（更快感知出图完成），之后 1.4s；失败 1.5s 重试
        setTimeout(tick,ticks<25?800:1400);
      },function(){setTimeout(tick,1500);});
    }
    setTimeout(tick,400);
  });
}
function run(job,att){
  var jid=String(job.id||'');
  function prog(st,pct,msg){post({type:'progress',jobId:jid,attempt:att,status:st,percent:pct||0,message:msg||''});}
  return new Promise(function(resolve,reject){
    if(!tk){
      ensureTk().then(function(ok){
        if(!ok){var e0=new Error('极绘AI 主界面尚未取得登录会话：请确认右侧栏极绘AI 已登录（已登录时可刷新一次页面）后重试');e0.code='NO_AUTH';return reject(e0);}
        run(job,att).then(resolve,reject);
      });
      return;
    }
    var kind=String(job.kind||'generate');
    /* 谈单库：打开方案讲解页面（/present 首页），只打开页面，不列项目、不统计、不做其他操作 */
    if(kind==='present_open'){
      prog('opening',30,'正在打开方案讲解页面…');
      try{
        if(location.pathname!=='/present'){
          try{window.history.pushState({},'','/present');window.dispatchEvent(new Event('popstate'));}catch(e0){try{window.dispatchEvent(new PopStateEvent('popstate'));}catch(e1){}}
        }
      }catch(e2){}
      var pStart=Date.now();
      function pOpened(){
        try{
          if(location.pathname==='/present'){
            var tx=document.body?String(document.body.innerText||''):'';
            if(/谈单|讲解|方案/.test(tx))return true;
            if(Date.now()-pStart>1500)return true;
          }
        }catch(e3){}
        if(Date.now()-pStart>4000)return 'timeout';
        return null;
      }
      (function waitP(){
        var r=pOpened();
        if(r===true){resolve({data:{opened:true}});return;}
        if(r==='timeout'){
          if(location.pathname==='/present'){resolve({data:{opened:true}});return;}
          // 兜底：路由未响应 pushState 时同标签跳转（先回执再跳转）
          resolve({data:{opened:true}});
          setTimeout(function(){try{location.assign('/present');}catch(e4){}},300);
          return;
        }
        setTimeout(waitP,120);
      })();
      return;
    }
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
      }else if(!pPlanSetKey&&!pProjectId){
        // 未指定项目：自动取谈单库第一个（最近更新的）项目直接进入演示，不展示列表/统计
        targetP=api('/api/skeleton/present-library?page=1&pageSize=50',{}).then(function(r){
          var d=r&&r.data||{};
          var ps=Array.isArray(d.projects)?d.projects:[];
          var lg=Array.isArray(d.legacy)?d.legacy:[];
          var first=ps[0]?{projectId:ps[0].projectId||'',planSetKey:ps[0].planSetKey||'',name:ps[0].name||''}:(lg[0]?{projectId:'',planSetKey:lg[0].planSetKey||'',name:''}:null);
          if(!first||!first.planSetKey)throw new Error('谈单库暂无可演示项目');
          return first;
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
          // 新窗口没拿到（被宿主/弹窗拦截）：先让结果回报完（约 0.9s），再同标签跳转，且必须带上一次性票据
          try{setTimeout(function(){try{location.assign(url);}catch(e4){}},900);}catch(e4){}
          return {mode:'same_tab',project_id:t.projectId||null,plan_set_key:t.planSetKey,name:t.name||null};
        });
      }).then(function(res){resolve({data:res});},function(e5){try{if(win&&!win.closed)win.close();}catch(e6){}reject(e5);});
      return;
    }
    /* 3D 空间骨架：列出骨架项目 */
    if(kind==='skeleton_list'){
      api('/api/skeleton/projects',{}).then(function(r){
        var ps=(r&&r.data&&Array.isArray(r.data.projects))?r.data.projects:[];
        function fallback(p){
          var sd=p.skeletonData||{};var vp=Array.isArray(p.viewpoints)?p.viewpoints:[];
          return {id:p.id,name:p.name||'',updated_at:p.updatedAt||'',linked_project_id:p.linkedProjectId||null,linked_project_name:p.linkedProjectName||'',walls:Array.isArray(sd.walls)?sd.walls.length:(Number(p.wallCount)||0),openings:Array.isArray(sd.openings)?sd.openings.length:0,rooms:Array.isArray(sd.rooms)?sd.rooms.length:0,viewpoints:vp.length||(Number(p.viewpointCount)||0)};
        }
        // 列表接口只回摘要（不含 skeletonData/墙门窗数量），逐项取详情拿到真实墙体/门窗/机位数（并行；失败回退列表字段）
        Promise.all(ps.map(function(p){
          return api('/api/skeleton/projects/'+encodeURIComponent(p.id),{}).then(function(dr){
            var d=(dr&&dr.data&&dr.data.project)||null;
            if(!d)return fallback(p);
            var sd=d.skeletonData||p.skeletonData||{};
            var vp=Array.isArray(d.viewpoints)?d.viewpoints:(Array.isArray(p.viewpoints)?p.viewpoints:[]);
            return {id:p.id,name:p.name||d.name||'',updated_at:d.updatedAt||p.updatedAt||'',linked_project_id:p.linkedProjectId||null,linked_project_name:p.linkedProjectName||'',walls:Array.isArray(sd.walls)?sd.walls.length:(Number(p.wallCount)||0),openings:Array.isArray(sd.openings)?sd.openings.length:0,rooms:Array.isArray(sd.rooms)?sd.rooms.length:0,viewpoints:vp.length||(Number(p.viewpointCount)||0)};
          },function(){return fallback(p);});
        })).then(function(list){
          resolve({data:{total:list.length,projects:list}});
        },function(e){reject(e);});
      },function(e){reject(e);});
      return;
    }
    /* 3D 空间骨架：进入骨架编辑器页面（不修改任何数据） */
    if(kind==='skeleton_open_editor'){
      var openPid=String(job.skeleton_project_id||'').trim();
      prog('opening',20,'正在打开轻量化骨架页面…');
      // 只打开页面：不再读取骨架项目/统计墙体门窗等任何数据
      skEnsureEditor(openPid).then(function(st){
        if(!st.ok){reject(new Error(st.error||'未能打开 3D 空间骨架编辑器'));return;}
        resolve({data:{opened:true}});
      },function(e){reject(e);});
      return;
    }
    /* 3D 空间骨架：DXF 导入（空白户型框架 / 方案户型框架） */
    if(kind==='skeleton_dxf_import'){
      skRunImport(job,prog).then(function(res){resolve(res);},function(e){reject(e);});
      return;
    }
    /* 3D 空间骨架：一键生成全屋机位 */
    if(kind==='skeleton_cameras'){
      skRunCameras(job,prog).then(function(res){resolve(res);},function(e){reject(e);});
      return;
    }
    /* 3D 空间骨架：生成全屋成套方案 */
    if(kind==='skeleton_suite'){
      skRunSuite(job,prog).then(function(res){resolve(res);},function(e){reject(e);});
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
    // 提示词加载与参考图上传并行：省掉一次串行往返（原实现先等提示词再开始上传）
    var uploadP=(function(){
      var baseUrl='',refUrl='',maskUrl='';
      prog('uploading',6,'正在上传参考图…');
      return uploadData(imgRaw,'agent').then(function(u){
        baseUrl=u;
        if(!refRaw)return null;
        prog('uploading',9,'正在上传参考素材图…');
        return uploadData(refRaw,'agent-ref').then(function(ru){
          refUrl=ru;
          if(!maskRaw)return null;
          prog('uploading',12,'正在上传选区掩码…');
          return uploadData(maskRaw,'agent-mask').then(function(mu){maskUrl=mu;});
        });
      }).then(function(){return {baseUrl:baseUrl,refUrl:refUrl,maskUrl:maskUrl};});
    })();
    Promise.all([promptP,uploadP]).then(function(arr){
      var prompt=arr[0],ups=arr[1];
      prog('creating',15,'正在创建出图任务…');
      var body={sceneId:sceneId,imageUrl:ups.baseUrl,generationMode:mode};
      if(prompt)body.prompt=prompt;
      if(mode==='skeleton'){
        if(ft==='style_transfer'){body.styleRefUrl=ups.refUrl;}
        else if(ft==='material_replace'||ft==='furniture_inlay'){body.materialReplaceMode=area;body.materialRefUrl=ups.refUrl;body.materialMaskImageUrl=ups.maskUrl;}
      }
      return api('/api/generation/create',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(created){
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
var seen={};var running=false;var runningJobId='';var pollingJob=false;var lastHiddenPoll=0;
function loadSeen(){
  try{var raw=sessionStorage.getItem('jh_agent_seen_v1');if(raw){var arr=JSON.parse(raw);if(Array.isArray(arr)){for(var i=0;i<arr.length;i++){if(typeof arr[i]==='string')seen[arr[i]]=1;}}}}catch(e){}
}
function saveSeen(){
  try{var keys=Object.keys(seen);if(keys.length>80)keys=keys.slice(keys.length-80);sessionStorage.setItem('jh_agent_seen_v1',JSON.stringify(keys));}catch(e){}
}
function loadLast(){try{var raw=sessionStorage.getItem('jh_agent_last_v1');return raw?JSON.parse(raw):null;}catch(e){return null;}}
function saveLast(key,payload){try{sessionStorage.setItem('jh_agent_last_v1',JSON.stringify({key:key,payload:payload}));}catch(e){}}
loadSeen();
function handleJob(job){
  var jid=String(job&&job.id||'');var att=Number(job&&job.attempt)||1;
  if(!jid)return;
  var key=jid+'@'+att;
  if(seen[key]){
    // 重复下发（卡片自动重发/重试）：幂等去重，不重复出图；若有最终结果则重发状态
    try{var lr=loadLast();if(lr&&lr.key===key&&lr.payload)post(lr.payload);}catch(e){}
    return;
  }
  if(running){
    // 同一任务的重发直接忽略；不同任务提示稍后再试（不写入 seen，避免该任务被永久吞掉）
    if(runningJobId!==jid)post({type:'error',jobId:jid,attempt:att,code:'BUSY',message:'上一条出图任务还在进行中，请等它完成后再试'});
    return;
  }
  var jts=Number(job&&job.ts)||0;
  if(jts&&Date.now()-jts>90000){
    seen[key]=1;saveSeen();
    // 超过 90 秒还没被取走的旧任务不执行（避免用户很久以后才被「补扣」出图）
    post({type:'error',jobId:jid,attempt:att,code:'EXPIRED',message:'出图任务等待超时（主界面未能及时响应），请点重试重新提交'});
    return;
  }
  seen[key]=1;saveSeen();
  running=true;runningJobId=jid;
  run(job,att).then(function(res){
    running=false;runningJobId='';
    var o={type:'done',jobId:jid,attempt:att};for(var k in res)o[k]=res[k];
    saveLast(key,o);
    post(o);try{pollJob(true);}catch(e){}
  },function(e){
    running=false;runningJobId='';
    var eo={type:'error',jobId:jid,attempt:att,code:(e&&e.code)||'FAIL',message:errMsg(e)};
    saveLast(key,eo);
    post(eo);try{pollJob(true);}catch(e2){}
  });
}
function pollJob(force){
  try{
    if(running)return;
    var now=Date.now();
    // 页面被遮挡/切走时仍以低频长轮询取任务，保证中继任务不会永远无人接收
    if(document.hidden&&!force){if(now-lastHiddenPoll<1200)return;lastHiddenPoll=now;}
    if(pollingJob)return;pollingJob=true;
    var wait=force?0:(document.hidden?2:7);
    var ctrl=null;try{if(typeof AbortController!=='undefined')ctrl=new AbortController();}catch(e){}
    var timer=setTimeout(function(){try{if(ctrl)ctrl.abort();}catch(e){}},wait*1000+8000);
    var opts={method:'GET'};if(ctrl)opts.signal=ctrl.signal;
    fetch(RELAY+'/job'+(wait?('?wait='+wait):''),opts).then(function(r){return r.json();}).then(function(j){
      clearTimeout(timer);pollingJob=false;
      var job=j&&j.job;if(job)handleJob(job);
      if(!running){setTimeout(function(){try{pollJob();}catch(e){}},120);}
    }).catch(function(){
      clearTimeout(timer);pollingJob=false;
      // 无论超时/断网：必须复位 pollingJob 并继续轮询，避免取任务循环永久卡死
      setTimeout(function(){try{pollJob();}catch(e){}},400);
    });
  }catch(e){pollingJob=false;}
}
function hb(){try{fetch(RELAY+'/heartbeat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({v:2,hasToken:!!tk,path:location.pathname||''})}).catch(function(){});}catch(e){}}
try{document.addEventListener('visibilitychange',function(){if(!document.hidden){lastHiddenPoll=0;try{pollJob(true);}catch(e){}try{hb();}catch(e){}}});}catch(e){}
hb();setInterval(hb,4000);
setInterval(function(){pollJob();},5000);setTimeout(function(){pollJob();},80);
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
