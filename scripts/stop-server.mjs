import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function stopServer(port = 8765) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 5189) {
    throw new Error('请选择 1024–65535 范围内的有效本地端口，5189 已保留。');
  }
  const base = `http://127.0.0.1:${port}`;
  const options = { redirect: 'error', signal: AbortSignal.timeout(5000) };
  let bootstrap;
  try {
    bootstrap = await fetch(base + '/api/bootstrap', options);
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return '本地服务未运行。';
    throw new Error('无法确认本地服务：' + error.message);
  }
  const app = bootstrap.ok && await bootstrap.json().catch(() => null);
  if (app?.application !== 'personal-intelligence-center' || !/^[0-9a-f]{64}$/.test(app.token)) {
    throw new Error('端口上的服务未提供个人情报中心停服标识。');
  }
  const response = await fetch(base + '/api/shutdown', {
    ...options, method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Local-Token': app.token },
    body: '{}',
  });
  if (response.status !== 202 || !(await response.json()).accepted) throw new Error('停服请求未获确认。');
  return '已接受停服请求，服务正在保存数据。';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await stopServer(Number(process.argv[2] || process.env.PIC_PORT || 8765)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
