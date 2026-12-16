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
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (key === 'host' || key.startsWith('cf-') || HOP_BY_HOP.includes(key)) continue;
    if (key === 'x-forwarded-for' || key === 'x-forwarded-proto' || key === 'x-forwarded-host' || key === 'x-real-ip') continue;
    if (key === 'origin' || key === 'referer') continue;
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
      redirect: 'manual',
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

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}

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
