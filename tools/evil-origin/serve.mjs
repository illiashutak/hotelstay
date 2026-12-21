// Serves the page of "another site" on its own origin: node tools/evil-origin/serve.mjs
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

createServer(async (_request, response) => {
  const page = await readFile(new URL('index.html', import.meta.url));
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
}).listen(8082, '127.0.0.1', () => console.log('http://localhost:8082'));
