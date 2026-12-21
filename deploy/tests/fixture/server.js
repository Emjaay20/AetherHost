const http = require('http');
const role = process.env.ROLE;
const delay = process.env.ROLLOUT_VERSION === 'new' ? 1500 : 0;
setTimeout(() => http.createServer(async (req, res) => {
  if (role === 'dashboard') {
    try {
      const check = await fetch(`${process.env.API_URL}/v1/ready`, { signal: AbortSignal.timeout(2000) });
      if (!check.ok) throw new Error('api unavailable');
    } catch { res.writeHead(503); res.end('api unavailable'); return; }
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(`${role} ready`);
}).listen(3000, '0.0.0.0'), delay);
