const { createPrivateKey, createPublicKey, sign } = require('node:crypto');
const { mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { Socket } = require('node:net');
const { join } = require('node:path');

const workspace = process.env.ENTRA_DATA_DIR;
const settingsPath = join(workspace, 'fixture.json');
const settings = () => JSON.parse(readFileSync(settingsPath, 'utf8'));
if (settings().crash) process.exit(17);
const lock = join(workspace, '.daemon.lock');
const marker = join(lock, `${process.pid}-00000000-0000-0000-0000-000000000001.pid`);
const secret = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 11)]),
  format: 'der',
  type: 'pkcs8',
});
const publicKey = createPublicKey(secret).export({ format: 'der', type: 'spki' });
writeFileSync(join(workspace, 'server-identity.json'), JSON.stringify({ serverPubKey: publicKey.toString('base64url') }));
mkdirSync(lock);
writeFileSync(marker, '');
process.on('exit', () => rmSync(lock, { recursive: true, force: true }));

let control;
function stop() {
  server.close();
  server.closeAllConnections();
  if (control) control.destroy();
}

const server = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
  const config = settings();
  const reply = (body, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify(body));
  };
  switch (pathname) {
    case '/health':
      return reply({ version: config.version ?? '1.1.1-fixture' }, config.health ?? 200);
    case '/api/pairing/identity': {
      const nonce = searchParams.get('nonce');
      const signature = sign(null, Buffer.from(`entra-pair-v1:${nonce}`), secret).toString('base64url');
      return reply({ nonce, signature });
    }
    case '/api/agents':
    case '/api/tasks':
    case '/api/conversations': {
      if (config.token && request.headers.authorization !== `Bearer ${config.token}`) return reply({}, 401);
      if (pathname === '/api/agents') return reply({ agents: [] });
      if (pathname === '/api/tasks') return reply(config.tasks ?? { tasks: [] }, config.activityStatus ?? 200);
      return reply(config.conversations ?? { conversations: [] });
    }
    default:
      return reply({}, 404);
  }
});
server.once('error', () => process.exit(18));
if (!settings().offline) server.listen(Number(process.env.PORT), '127.0.0.1');
process.on('SIGTERM', () => {
  if (!settings().ignoreTermination) stop();
});
if (process.argv.includes('--desktop-control')) {
  control = new Socket({ fd: 3, readable: true, writable: true });
  control.on('end', stop);
  control.on('error', stop);
  control.on('data', (data) => {
    if (data.length !== 1 || data[0] !== 0) process.exit(19);
    if (settings().busy) control.write(Buffer.from([1]));
    else control.write(Buffer.from([0]), stop);
  });
}
