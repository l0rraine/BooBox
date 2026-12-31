import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

async function aggregateFixtures() {
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    const typed = pathname === '/typed';
    const source = typed ? '乙' : searchParams.get('source');
    let q = searchParams.get('q');
    const invalid = () => res.writeHead(400).end('invalid fixture request');
    if (req.headers.cookie || req.headers.authorization || req.headers.accept !== 'application/json') return invalid();
    if (typed) {
      if (req.headers['x-fixture'] !== 'ready') return invalid();
      if (req.method === 'POST') {
        let body = '';
        req.setEncoding('utf8');
        for await (const part of req) {
          body += part;
          if (body.length > 4096) return invalid();
        }
        if (q || req.headers['content-type'] !== 'application/json'
          || body !== JSON.stringify({ q: '汉字', page: 1, filters: [{}, {}] })) return invalid();
        q = '汉字';
      } else if (req.method !== 'GET' || q !== '星河') return invalid();
    } else if (!q || req.method !== 'GET' || pathname !== '/scoped' || source !== '甲') return invalid();
    const book = { book_id: q, source, title: q, author: '山人' };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ data: typed ? { list: [book] } : [book] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  return {server, port: address.port};
}

const dir = mkdtempSync(join(tmpdir(), 'boobox-aggregate-'));
const file = join(dir, 'rules.json');
const {server, port} = await aggregateFixtures();
try {
  writeFileSync(file, readFileSync('tests/fixtures/aggregate.json', 'utf8').replaceAll('FIXTURE_PORT', String(port)));
  const child = spawn('cargo', ['test', '--lib', 'preview::aggregate_contract::converter_aggregate_contract', '--', '--ignored', '--exact'], {
    cwd: 'src-tauri', stdio: ['ignore', 'pipe', 'inherit'],
    env: {...process.env, BOOBOX_AGGREGATE_CONTRACT: file},
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
  const [code] = await once(child, 'close');
  if (code || !output.includes('converter_aggregate_contract ... ok')) process.exitCode = 1;
} finally {
  server.close();
  rmSync(file, {force:true});
  rmdirSync(dir);
}
