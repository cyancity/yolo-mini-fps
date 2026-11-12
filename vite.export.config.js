// 给 UE5 导出场景用（dev/export_ue.html）：不带热更新，多一个只能写进 dev/out/ 的存文件接口。
// 只在开发服务器上有，打包不受影响
import { defineConfig } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const OUT = path.resolve('dev/out');

function saveEndpoint() {
  return {
    name: 'save-endpoint',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__save', async (req, res) => {
        const rel = new URL(req.url, 'http://localhost').searchParams.get('path') || '';
        const file = path.resolve(OUT, rel);
        if (req.method !== 'POST' || !file.startsWith(OUT + path.sep)) {
          res.statusCode = 400;
          res.end('bad request');
          return;
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, Buffer.concat(chunks));
        res.end('ok');
      });
    },
  };
}

export default defineConfig({ server: { hmr: false }, plugins: [saveEndpoint()] });
