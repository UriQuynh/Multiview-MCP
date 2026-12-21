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
  if (req.url === '/headers') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(req.headers)) }
  res.writeHead(404); res.end('nope')
}).listen(5055, '127.0.0.1', () => console.log('site on 5055'))
