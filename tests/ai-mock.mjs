import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';

export async function localAI() {
  const key = randomBytes(24).toString('hex');
  const payload = { summary: '硬件研究团队开放申请。', score: 89, priority: 'P0', reason: '与所关注的方向相关。', tags: ['研究','硬件'] };
  const state = { payload, status: 200, calls: 0, active: 0, peak: 0, delay: 0, redirect: '', malformed: false };
  const server = http.createServer(async (req,res) => {
    state.calls++;
    state.active++;
    state.peak = Math.max(state.peak,state.active);
    res.on('close', () => state.active--);
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end(); return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    state.last = JSON.parse(Buffer.concat(chunks));
    if (state.delay) await new Promise(r => setTimeout(r,state.delay));
    if (res.destroyed) return;
    res.writeHead(state.status,{ 'Content-Type': 'application/json', ...(state.redirect ? { Location: state.redirect } : {}) });
    res.end(JSON.stringify({ choices: [{ message: { content: state.malformed ? 'not JSON' : JSON.stringify(state.payload) } }] }));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return { key, state, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
