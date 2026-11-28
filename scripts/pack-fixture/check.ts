// Runs inside the throwaway project pack-check.ts builds, against the packages
// installed there from their tarballs — never against this repository's
// workspaces. Every import below is resolved the way it is for a creator who
// installed from npm, so a file missing from a tarball, an export map pointing
// nowhere or a dependency left undeclared fails here as it would for them.
import { connect } from 'node:net';
import { join } from 'node:path';

import { clientPath } from '@mudloom/client';
import { GameEngine } from '@mudloom/server';
import type { ILogger } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';
import { MemoryTransport } from '@mudloom/transport-memory';
import { SocketIOTransport } from '@mudloom/transport-socketio';
import { TelnetTransport } from '@mudloom/transport-telnet';

// A warning or an error from any package is a failure, as it is in every
// other gate of this repository: the run only passes clean.
const complaints: string[] = [];
const logger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: (message, data) => complaints.push(`warn: ${message} ${JSON.stringify(data ?? {})}`),
  error: (message, data) => complaints.push(`error: ${message} ${JSON.stringify(data ?? {})}`),
};

function fail(reason: string): never {
  throw new Error(reason);
}

async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const memory = new MemoryTransport();
const web = new SocketIOTransport({ port: 0, clientPath });
const telnet = new TelnetTransport({ port: 0 });

const engine = new GameEngine({
  name: 'Pack Check',
  gamePath: join(import.meta.dirname, 'game'),
  logger,
  stores: makeSqliteStores({ dbPath: ':memory:', logger }),
  transports: [memory, web, telnet],
});

await engine.loadWorld();
await engine.start();

try {
  // The engine, the stores and a command from the world, over the transport
  // with no wire.
  const client = memory.connect();
  client.send({ type: 'player:join', username: 'Packer' });
  await until('the welcome', () => client.received.some((m) => m.type === 'game:welcome'));
  client.send({ type: 'player:command', input: 'say hello' });
  await until('the chat line', () =>
    client.received.some((m) => m.type === 'room:chat' && m.data.message === 'hello'),
  );
  client.close();

  // The prebuilt client, served from the path its package exports: the page
  // and every asset it names, since a page alone is served whether or not the
  // bundle beside it exists.
  const base = `http://localhost:${web.getPort() ?? fail('no web port')}`;
  const page = await fetch(`${base}/`);
  const html = await page.text();
  if (page.status !== 200 || !html.includes('id="root"')) fail(`GET / answered ${page.status}`);
  const assets = html.match(/\/assets\/[^"]+/g) ?? [];
  if (assets.length === 0) fail('the page names no assets');
  for (const asset of assets) {
    const response = await fetch(base + asset);
    await response.arrayBuffer();
    if (response.status !== 200) fail(`GET ${asset} answered ${response.status}`);
  }

  // The telnet transport answering a connection with its greeting.
  const greeting = await new Promise<string>((resolve, reject) => {
    const socket = connect(telnet.getPort() ?? fail('no telnet port'), '127.0.0.1');
    socket.once('data', (chunk) => {
      socket.destroy();
      resolve(chunk.toString('utf8'));
    });
    socket.once('error', reject);
  });
  if (!greeting.includes('Type a name')) fail(`unexpected telnet greeting: ${greeting}`);
} finally {
  await engine.stop();
}

if (complaints.length > 0) fail(`the run logged:\n${complaints.join('\n')}`);
console.log('pack check: the installed packages boot a world and serve it');
