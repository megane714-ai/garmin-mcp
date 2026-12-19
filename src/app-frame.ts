/**
 * The app frame shared by the app screen and the older pages (settings, goals, ...): dark theme, header with the gear, bottom tabs,
 * and the signed cookie that keeps the person signed in for 30 days.
 */

export const COOKIE = "home_session";
export const MAX_AGE = 30 * 86400;

export const escapeHtml = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// ---------------------------------------------------------------- sign-in (signed cookie)

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sameText(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([hmacHex("cmp", a), hmacHex("cmp", b)]);
  return x === y;
}

export async function makeSession(password: string, now: Date): Promise<string> {
  const expires = Math.floor(now.getTime() / 1000) + MAX_AGE;
  return `${expires}.${await hmacHex(password, `home:${expires}`)}`;
}

export async function sessionValid(cookieHeader: string | null, password: string, now: Date): Promise<boolean> {
  const raw = (cookieHeader ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [expires, sig] = raw.slice(COOKIE.length + 1).split(".");
  if (!expires || !sig || !/^\d+$/.test(expires) || Number(expires) < now.getTime() / 1000) return false;
  return sameText(sig, await hmacHex(password, `home:${expires}`));
}

// ---------------------------------------------------------------- page shell

const CSS = `
:root{--bg:#0b0f17;--card:#141b29;--ink:#f1f5f9;--sub:#8b98ad;--line:#232d42;--accent:#3b9eff;--ok:#34d399;--warn:#fbbf24;--bad:#f87171;--warnbg:#2a2110;--bar:#232d42}
*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Hiragino Sans",sans-serif;padding:max(10px,env(safe-area-inset-top)) 14px calc(84px + env(safe-area-inset-bottom))}
main{max-width:34rem;margin:0 auto}header{display:flex;justify-content:space-between;align-items:center;margin:4px 0 6px}header h1{font-size:22px;margin:0}
.gear{width:38px;height:38px;border-radius:50%;background:var(--card);border:1px solid var(--line);display:flex;align-items:center;justify-content:center;color:var(--ink);text-decoration:none;font-size:20px}
h1{font-size:20px;margin:6px 0 2px}h2{font-size:13px;margin:22px 0 8px;color:var(--sub);letter-spacing:.06em;font-weight:600}h3{font-size:15px;margin:16px 0 6px}
.sub{color:var(--sub);font-size:13px}.ink{color:var(--ink)}.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin:8px 0}
.warn{background:var(--warnbg);border-color:#5b4513}.warn b:first-child{color:var(--warn)}.warn-t{color:var(--warn)}
.linkcard{display:block;color:inherit;text-decoration:none}.linkcard .top{display:flex;justify-content:space-between;gap:8px}
.row{display:flex;align-items:center;gap:10px;margin:8px 0}.row .name{width:3.6rem;font-weight:600}.row .num{min-width:4.6rem;text-align:right;font-size:13px;color:var(--sub);font-variant-numeric:tabular-nums}
.rsub{margin:-4px 0 6px 3.4rem;font-size:12px}
.bar{flex:1;height:12px;background:var(--bar);border-radius:6px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent);border-radius:6px}.bar i.done{background:var(--ok)}.bar i.mid{background:var(--warn)}.bar i.low{background:var(--bad)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.chip{font-size:12px;padding:3px 10px;border-radius:999px;background:var(--bar);color:var(--ink);text-decoration:none}
.chip.up{background:var(--ok);color:#06281c;font-weight:600}.chip.hold{background:var(--warn);color:#111}.chip.gray{background:var(--bar);color:var(--sub)}
.up-t{color:var(--ok)}.dn-t{color:var(--warn)}svg.sp{vertical-align:middle}
details{margin:8px 0}summary{cursor:pointer;list-style:none;padding:13px 14px;background:var(--card);border:1px solid var(--line);border-radius:16px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
summary::-webkit-details-marker{display:none}summary span{font-weight:400;font-size:13px;color:var(--sub)}
details[open] summary{border-bottom-left-radius:0;border-bottom-right-radius:0}
.ex{padding:11px 14px;background:var(--card);border:1px solid var(--line);border-top:none}.ex:last-child{border-radius:0 0 16px 16px}.ex.solo{border:1px solid var(--line);border-radius:14px;margin:8px 0}
.ex .top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ex .nm{font-weight:600;font-size:15px}.ex .sets{font-size:13px;color:var(--sub);margin-top:2px}
.days{display:grid;grid-template-columns:repeat(auto-fill,minmax(7.6rem,1fr));gap:8px}.day{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:9px 11px;font-size:13px}.day b{font-size:14px}
.big{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;text-align:center}.big div{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 4px}.big b{display:block;font-size:22px}
.big4{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;text-align:center}.big4 div{display:flex;flex-direction:column}.big4 b{font-size:20px}.big4 small,.big b small{font-size:12px;font-weight:400;color:var(--sub)}
.bigno{font-size:34px;font-weight:700}.bigno small{font-size:16px;color:var(--sub);font-weight:400}
.links{display:grid;grid-template-columns:1fr 1fr;gap:8px}.links a{display:block;text-align:center;padding:13px 6px;background:var(--card);border:1px solid var(--line);border-radius:14px;color:var(--accent);text-decoration:none;font-weight:600}
.list a{display:flex;flex-direction:column;gap:2px;padding:13px 14px;background:var(--card);border:1px solid var(--line);border-top:none;color:var(--ink);text-decoration:none}.list a:first-child{border-top:1px solid var(--line);border-radius:16px 16px 0 0}.list a:last-child{border-radius:0 0 16px 16px}.list a:only-child{border-radius:16px}
.seg{display:flex;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:3px;margin:8px 0}.seg a{flex:1;text-align:center;padding:8px 0;border-radius:9px;color:var(--sub);text-decoration:none;font-size:14px;font-weight:600}.seg a.on{background:var(--bar);color:var(--ink)}
.strip{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin:8px 0}.sd{display:flex;flex-direction:column;align-items:center;gap:2px;text-decoration:none;color:var(--sub);font-size:12px;padding:6px 0;border-radius:12px}.sd b{font-size:15px;color:var(--ink);width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center}.sd.today b{background:var(--accent);color:#fff}.sd i{width:6px;height:6px;border-radius:50%;background:transparent}.sd.on i{background:var(--ok)}.donuts{display:grid;grid-template-columns:repeat(4,1fr);gap:12px 6px}.dn{display:flex;flex-direction:column;align-items:center;gap:2px;font-size:12px;color:var(--sub)}.dn svg{width:62px;height:62px}.dn b{font-size:13px;color:var(--ink)}
.back{display:inline-block;color:var(--accent);text-decoration:none;margin:6px 0}details.mini{margin:6px 0 0}details.mini>summary{background:none;border:0;padding:6px 0;font-weight:600;font-size:13px;color:var(--accent);border-radius:0;justify-content:flex-start;gap:6px}details.mini[open]>summary{border-radius:0}nav.tabs a{position:relative}nav.tabs a .badge{position:absolute;top:0;left:calc(50% + 6px);min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--bad);color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;box-sizing:border-box}#ld{position:fixed;top:0;left:0;right:0;height:3px;z-index:99;overflow:hidden;opacity:0;pointer-events:none;transition:opacity .15s}.busy #ld{opacity:1}#ld i{display:block;height:100%;width:40%;background:var(--accent);border-radius:2px;animation:ldmove 1s ease-in-out infinite}@keyframes ldmove{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}.busy main{opacity:.6;transition:opacity .2s}button:disabled{opacity:.7}
table.cmp{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;font-size:13px}table.cmp th,table.cmp td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left}table.cmp th{color:var(--sub);font-weight:600}
nav.tabs{position:fixed;left:0;right:0;bottom:0;background:rgba(14,19,30,.94);backdrop-filter:blur(12px);border-top:1px solid var(--line);display:flex;justify-content:space-around;padding:6px 6px calc(6px + env(safe-area-inset-bottom))}
nav.tabs a{flex:1;display:flex;flex-direction:column;align-items:center;gap:1px;color:var(--sub);text-decoration:none;font-size:11px;padding:4px 0;border-radius:12px}nav.tabs a svg{width:24px;height:24px}nav.tabs a.on{color:var(--accent)}
input,button,select,textarea{font-size:16px;padding:.7rem;width:100%;margin:.3rem 0;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);font-family:inherit}button{background:var(--accent);color:#fff;border:none;font-weight:600}button.ghost{background:transparent;border:1px solid var(--line);color:var(--ink);font-weight:500}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);padding:.8rem;border-radius:12px;font-size:13px;overflow-x:auto}
td,th{padding:.4rem .3rem;border-bottom:1px solid var(--line);text-align:left;font-size:14px}table{border-collapse:collapse;width:100%}
input.n{width:4.2rem;padding:.4rem}input.k{width:1.4rem;height:1.4rem;margin:0}fieldset{margin:1rem 0;border:1px solid var(--line);border-radius:12px}legend{font-weight:700;padding:0 .4rem}
label{display:block;font-size:14px;color:var(--sub);margin-top:.5rem}label.c{display:flex;align-items:center;gap:.7rem;padding:.6rem 0;border-bottom:1px solid var(--line);color:var(--ink);font-size:16px;margin:0}label.c input{width:1.4rem;height:1.4rem;margin:0}a{color:var(--accent)}
.tg{display:inline-block;margin:0;position:relative;overflow:hidden}.tg input{position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;margin:0}.tg span,.pl{display:inline-block;padding:6px 11px;border-radius:999px;border:1px solid var(--line);background:var(--bg);color:var(--sub);font-size:13px;font-weight:600;white-space:nowrap}.tg input:checked+span,.pl.on{background:var(--accent);border-color:var(--accent);color:#fff}.tg input:focus-visible+span{outline:2px solid var(--warn)}
.pls{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.rrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 2px;border-bottom:1px solid var(--line)}.rrow b{width:1.6rem;font-size:16px}
.mnav{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:6px 0}.mnav>a{width:42px;height:38px;display:flex;align-items:center;justify-content:center;background:var(--card);border:1px solid var(--line);border-radius:12px;color:var(--ink);text-decoration:none;font-size:22px}.jump{margin:0;flex:1;position:relative}.jump summary{justify-content:center;gap:6px;padding:8px 10px;font-size:17px}.jump form{display:flex;gap:6px;margin-top:6px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:8px}.jump select,.jump button{font-size:16px;padding:8px;border-radius:10px;background:var(--bg);color:var(--ink);border:1px solid var(--line)}.jump button{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.cal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}.dw{text-align:center;font-size:11px;color:var(--sub);padding:2px 0}.cd{min-height:66px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:4px 2px;display:flex;flex-direction:column;align-items:center;gap:2px;color:var(--ink);text-decoration:none;overflow:hidden}.cd.off{background:transparent;border-color:transparent}.cd b{font-size:13px;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center}.cd.today b{border:1.5px solid var(--warn)}.cd i,.lg i{font-style:normal;font-size:9px;max-width:100%;overflow:hidden;white-space:nowrap;line-height:1.25;padding:0 3px;border-radius:4px}.cd i.w,.lg i.w{background:#0f3d2e;color:var(--ok)}.cd i.e,.lg i.e{background:#10304f;color:var(--accent)}.cd i.g,.lg i.g{background:#3a2e0c;color:var(--warn)}.cd.done{background:#123f30;border-color:#1f6b4f}.cd.sel{background:var(--accent);border-color:var(--accent)}.cd.sel b{color:#fff}.cd.sel i{background:rgba(255,255,255,.88);color:#0b2a4a}.lg{margin-left:6px}.lg i{font-size:11px;margin:0 2px 0 6px}
.dayin{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 12px;margin:8px 0;scroll-margin-top:8px}.dayin.today{border-color:var(--warn)}.dh{display:flex;align-items:baseline;gap:4px}.dh b{font-size:20px}.dayin .it{display:flex;align-items:center;gap:4px;margin:6px 0}.dayin .it input{min-width:0;font-size:15px;padding:7px 6px;border-radius:9px;background:var(--bg);color:var(--ink);border:1px solid var(--line)}.dayin .it{flex-wrap:wrap}.dayin .it select{font-size:15px;padding:7px 4px;border-radius:9px;background:var(--bg);color:var(--ink);border:1px solid var(--line);min-width:0}.dayin .it .tm{display:flex;align-items:center;gap:3px}.dayin .it .tx{display:flex;gap:6px;flex:1 1 100%}.dayin .it .tx input[type=text]{flex:1 1 0;width:auto;height:auto;min-width:0;margin:0}.dayin .it .tx .xbtn{width:auto;margin:0}.xbtn{flex:none;padding:7px 12px;border-radius:9px;border:1px solid var(--bad);background:transparent;color:var(--bad);font-size:14px;font-weight:600}.hid{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;padding:0;border:0;pointer-events:none}.dayin details.add{margin:4px 0 0}.savebar{position:sticky;bottom:calc(76px + env(safe-area-inset-bottom));padding:8px 0;background:linear-gradient(transparent,var(--bg) 40%)}.savebar button{width:100%;font-size:17px;padding:13px;border-radius:14px;border:0;background:var(--accent);color:#fff;font-weight:700}
`;

const ICONS: Record<string, string> = {
  home: '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" fill="currentColor"/>',
  log: '<path d="M5 3h11l3 3v15H5z M8 9h8 M8 13h8 M8 17h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  analysis: '<path d="M5 20V11 M12 20V4 M19 20v-6" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/>',
  plan: '<path d="M4 6h16v14H4z M4 10h16 M8 3v5 M16 3v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  body: '<circle cx="12" cy="5" r="2.5" fill="currentColor"/><path d="M12 9v6 M7 11h10 M9 21l3-6 3 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
};

const TABS: { key: string; label: string }[] = [
  { key: "home", label: "ホーム" },
  { key: "log", label: "記録・予定" },
  { key: "analysis", label: "分析" },
  { key: "plan", label: "ワークアウト" },
  { key: "body", label: "ボディ" },
];

/**
 * Shows that something is happening: a bar at the top and a dimmed page while a link or a form is loading, and the pressed button is disabled
 * ("実行中…"), which also stops a double press. It is the only script; the page policy allows exactly this text (by its hash).
 */
export const LOADING_SCRIPT = `(function(){var d=document.documentElement;function busy(){d.classList.add('busy')}document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a||e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||a.target==='_blank')return;var h=a.getAttribute('href')||'';if(h.charAt(0)==='#'||h.indexOf('mailto:')===0||h.indexOf('tel:')===0)return;busy()},true);document.addEventListener('submit',function(e){var f=e.target;busy();setTimeout(function(){var b=f.querySelectorAll('button');for(var i=0;i<b.length;i++)b[i].disabled=true;var s=e.submitter||b[0];if(s)s.textContent='実行中…'},0)},true);window.addEventListener('pageshow',function(e){if(e.persisted)location.reload()})})();(function(){function v(s){return s&&s.value!==''?parseInt(s.value,10):-1}function pad(n){return(n<10?'0':'')+n}function sync(r,user){var fh=r.querySelector('[data-k=fh]'),fm=r.querySelector('[data-k=fm]'),eh=r.querySelector('[data-k=eh]'),em=r.querySelector('[data-k=em]');if(!fh||!fm||!eh||!em)return;var h=v(fh),m=Math.max(0,v(fm));if(h>=0&&user==='s'&&(v(eh)<0||v(eh)*60+Math.max(0,v(em))<=h*60+m)){var t=Math.min(h*60+m+60,1435);eh.value=String(Math.floor(t/60));em.value=pad(t%60)}else if(h>=0&&user==='e'&&v(eh)>=0&&v(eh)*60+Math.max(0,v(em))<=h*60+m){var u=Math.min(h*60+m+5,1435);eh.value=String(Math.floor(u/60));em.value=pad(u%60)}var i,o;for(i=0;i<eh.options.length;i++){o=eh.options[i];o.disabled=o.value!==''&&h>=0&&parseInt(o.value,10)<h}for(i=0;i<em.options.length;i++){o=em.options[i];o.disabled=h>=0&&v(eh)===h&&parseInt(o.value,10)<=m}}document.addEventListener('change',function(e){var t=e.target,r=t&&t.closest?t.closest('.it'):null;var k=t.getAttribute?t.getAttribute('data-k'):null;if(r&&k)sync(r,k.charAt(0)==='f'?'s':'e')});var rs=document.querySelectorAll('.it');for(var j=0;j<rs.length;j++)sync(rs[j],false)})();`;
export const LOADING_SCRIPT_HASH = "sha256-wfXMetNno2RR1awaAYC4kpul63VhMUJ6pxy8ZJcs7IY=";

const HEAD = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>健康管理</title>
<link rel="manifest" href="/report/home.webmanifest"><link rel="apple-touch-icon" href="/report/home-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="健康管理"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="#0b0f17"><style>${CSS}</style></head><body><div id="ld"><i></i></div><main>`;

export function shell(title: string, active: string, body: string, status = 200, cookie?: string, withNav = true, badges: Record<string, number> = {}): Response {
  const nav = withNav
    ? `<nav class="tabs">${TABS.map((t) => `<a href="/report/home?tab=${t.key}" class="${t.key === active ? "on" : ""}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[t.key]}</svg>${t.label}${badges[t.key] ? `<span class="badge">${badges[t.key]}</span>` : ""}</a>`).join("")}</nav>`
    : "";
  const header = withNav ? `<header><h1>${escapeHtml(title)}</h1><a class="gear" href="/report/home?tab=settings" aria-label="設定">⚙</a></header>` : "";
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src '${LOADING_SCRIPT_HASH}'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(`${HEAD}${header}${body}</main>${nav}<script>${LOADING_SCRIPT}</script></body></html>`, { status, headers });
}

/** The same app frame for the older pages (settings, goals, ...): dark theme, header and bottom tabs. */
export function appPage(title: string, body: string, status = 200, cookie?: string): Response {
  return shell(title, "settings", `<a class="back" href="/report/home?tab=settings">‹ 設定</a>${body}`, status, cookie);
}

/** Cookie value that keeps the person signed in for 30 days (shared by the app screen and the settings pages). */
export async function sessionCookie(password: string, now: Date): Promise<string> {
  return `${COOKIE}=${await makeSession(password, now)}; Max-Age=${MAX_AGE}; Path=/report; HttpOnly; Secure; SameSite=Strict`;
}

// ---- END OF app-frame.ts ----