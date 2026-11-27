import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';

const port = Number(process.env.PIC_PORT || 8765);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 5189) {
  throw new Error('请选择有效且非 5189 的本地端口。');
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = `http://127.0.0.1:${port}/`;
const backgroundMode = process.argv.includes('--background');

function openBrowser(targetUrl) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', targetUrl], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function isAlreadyRunning() {
  try {
    const res = await fetch(`${url}api/bootstrap`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.version && Array.isArray(data?.categories));
  } catch {
    return false;
  }
}

if (await isAlreadyRunning()) {
  console.log(`个人情报中心已在 ${url} 运行，正在为你打开浏览器…`);
  openBrowser(url);
} else if (backgroundMode) {
  const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 150));
    if (await isAlreadyRunning()) break;
  }
  openBrowser(url);
} else {
  const app = await startServer({
    port,
    dataDir: process.env.PIC_DATA_DIR ? path.resolve(process.env.PIC_DATA_DIR) : path.join(root, 'data'),
    seed: process.env.PIC_SEED !== '0',
    schedule: process.env.PIC_SCHEDULE !== '0',
  });
  const liveUrl = `http://127.0.0.1:${app.port}/`;
  console.log(`个人情报中心已启动：${liveUrl}（按 Ctrl+C 停止本地服务）`);
  openBrowser(liveUrl);

  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await app.close();
      process.exitCode = 0;
    });
  }
}
