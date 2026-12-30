import { createServer } from 'node:http'
const page = (user) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test app</title></head>
<body>
<h1 id="who">${user ? 'Logged in as ' + user : 'Not logged in'}</h1>
<form method="POST" action="/login"><label>Username <input name="u" id="u"></label><button type="submit">Sign in</button></form>
<button id="inc" onclick="this.textContent = 'Count ' + (++window.c || (window.c=1))">Count 0</button>
<pre id="env"></pre>
<script>
document.getElementById('env').textContent = JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, touch: navigator.maxTouchPoints, mobile: navigator.userAgentData && navigator.userAgentData.mobile, platform: navigator.userAgentData && navigator.userAgentData.platform, ls: localStorage.getItem('k')});
localStorage.setItem('k', ${JSON.stringify(user || '')} || localStorage.getItem('k') || '');
console.log('page loaded for', ${JSON.stringify(user || 'anon')});
fetch('/missing-api');
</script></body></html>`
createServer((req, res) => {
  const cookie = /user=([^;]+)/.exec(req.headers.cookie || '')?.[1]
  if (req.method === 'POST' && req.url === '/login') {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const u = new URLSearchParams(b).get('u')
      res.writeHead(302, { 'set-cookie': `user=${encodeURIComponent(u)}; Path=/; Max-Age=86400`, location: '/' }); res.end()
    }); return
  }
  if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(cookie && decodeURIComponent(cookie))) }
  if (req.url.startsWith('/select')) {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;height:100vh;position:relative">
<select id="s" style="position:absolute;left:55%;top:70%;font-size:16px;height:40px"><option>50 / trang<option>100 / trang<option>200 / trang</select>
<select id="g"><optgroup label="A & B"><option value="a">a<option value="b" disabled>b</optgroup><hr><option value="c">c</select>
<select id="own" onmousedown="event.preventDefault()"><option>custom</select><select id="off" disabled><option>off</select>
<script>window.ev = []; for (const t of ['input', 'change']) addEventListener(t, (e) => ev.push(t + ':' + e.target.value))</script></body></html>`)
  }
  if (req.url === '/headers') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(req.headers)) }
  res.writeHead(404); res.end('nope')
}).listen(5055, '127.0.0.1', () => console.log('site on 5055'))
