import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PASSWORD = 'p@ss word';
const INTERNAL_URL = `postgresql://reader:${encodeURIComponent(PASSWORD)}@db.railway.internal:5432/app?sslmode=require`;
const WRITE_SECRET = 'read-write-secret';

const FAKE_RAILWAY = `#!/usr/bin/env bun
const fs = require('node:fs');
const args = process.argv.slice(2);
const document = args[1];
fs.appendFileSync(import.meta.dir + '/railway.log', args.join(' ') + '\\n');
const reply = (data) => console.log(JSON.stringify({ data }));
if (document.includes('project(')) {
  reply({ project: {
    services: { edges: [{ node: { id: 'svc-db', name: 'example-db' } }] },
    environments: { edges: [{ node: { id: 'env-prod', name: 'production' } }, { node: { id: 'env-staging', name: 'staging' } }] },
  } });
} else if (document.includes('serviceInstance(')) {
  reply({ serviceInstance: { id: 'instance-1', latestDeployment: { id: 'dep-1' } } });
} else if (document.includes('variables(')) {
  const url = process.env.FAKE_URL;
  reply({ variables: {
    DATABASE_URL: '${WRITE_SECRET}',
    RAILWAY_PRIVATE_DOMAIN: 'db.railway.internal',
    ...(url === '' ? {} : { READONLY_DATABASE_URL: url }),
  } });
} else {
  process.exit(1);
}
`;

/** Listens where `-L` says and reports ready, like an ssh that authenticated. SIGUSR2 drops it. */
const FAKE_SSH = `#!/usr/bin/env bun
const fs = require('node:fs');
const args = process.argv.slice(2);
const forward = args[args.indexOf('-L') + 1].split(':');
process.on('SIGUSR2', () => process.exit(255));
fs.writeFileSync(import.meta.dir + '/ssh.json', JSON.stringify({ pid: process.pid, args }));
Bun.listen({ hostname: forward[0], port: Number(forward[1]), socket: { data() {} } });
console.log(args.find((arg) => arg.startsWith('LocalCommand=echo ')).slice('LocalCommand=echo '.length));
`;

/** The command run through the tunnel: says what it was given, then does what `FAKE_CHILD` says. */
const FAKE_CHILD = `#!/usr/bin/env bun
const fs = require('node:fs');
fs.writeFileSync(import.meta.dir + '/child.pid', String(process.pid));
const mode = process.env.FAKE_CHILD ?? 'report';
if (mode === 'report') {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('PG') || name === 'DATABASE_URL'));
  console.log(JSON.stringify({ args: process.argv.slice(2), env }));
  process.exit(Number(process.env.FAKE_CHILD_CODE ?? 0));
}
if (mode === 'wait') {
  process.on('SIGTERM', () => { console.log('child got SIGTERM'); process.exit(7); });
  console.log('child ready');
  setInterval(() => {}, 1000);
}
if (mode === 'die') {
  console.log('child ready');
  setInterval(() => {}, 1000);
}
if (mode === 'count') {
  let interrupts = 0;
  process.on('SIGINT', () => {
    interrupts++;
    // Long enough for a second delivery to arrive.
    setTimeout(() => { console.log('interrupts ' + interrupts); process.exit(0); }, 300);
  });
  console.log('child ready');
  setInterval(() => {}, 1000);
}
if (mode === 'interactive') {
  let interrupts = 0;
  process.on('SIGINT', () => { interrupts++; console.log('interrupt ' + interrupts); });
  console.log('child ready tty=' + process.stdin.isTTY);
  process.stdin.on('data', (data) => {
    console.log('read ' + data.toString().trim() + ' after ' + interrupts);
    process.exit(0);
  });
}
`;

const directory = mkdtempSync(join(tmpdir(), 'traces-connect-'));
for (const [name, source] of [
  ['railway', FAKE_RAILWAY],
  ['ssh', FAKE_SSH],
  ['fake-psql', FAKE_CHILD],
] as const) {
  writeFileSync(join(directory, name), source);
  chmodSync(join(directory, name), 0o755);
}

const database = (extra: object = {}) => ({
  engine: 'postgres',
  provider: 'railway',
  project: 'proj-1',
  service: 'example-db',
  ...extra,
});

const writeConfig = (
  databases: Record<string, object> | undefined,
  extra: object = { railway: { auth: 'cli' } },
) => {
  const path = join(directory, `config-${crypto.randomUUID()}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      projects: {
        app: {
          matcher: { type: 'git', repo: 'acme/app' },
          services: { web: { otelService: 'web' } },
          ...extra,
          ...(databases === undefined ? {} : { databases }),
        },
      },
    }),
  );
  return path;
};

const config = writeConfig({ main: database() });
const main = join(import.meta.dir, '..', 'src', 'main.ts');

const environmentWith = (extra: Record<string, string>) => ({
  ...process.env,
  PATH: `${directory}:${process.env.PATH}`,
  FAKE_URL: INTERNAL_URL,
  ...extra,
});

const cli = (args: Array<string>, file = config) => [
  'bun',
  main,
  '--config',
  file,
  '--project',
  'app',
  ...args,
];

beforeEach(() => {
  for (const name of ['ssh.json', 'child.pid', 'railway.log']) {
    rmSync(join(directory, name), { force: true });
  }
});

afterAll(() => {
  rmSync(directory, { recursive: true });
});

const spawnCli = (
  args: Array<string>,
  extra: Record<string, string> = {},
  file = config,
) =>
  Bun.spawn(cli(args, file), {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: environmentWith(extra),
  });

const run = async (
  args: Array<string>,
  extra: Record<string, string> = {},
  file = config,
) => {
  const child = spawnCli(args, extra, file);
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

/** Reads a stream until `text` shows up; returns all of it so far. */
const readUntil = async (stream: ReadableStream<Uint8Array>, text: string) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  while (!seen.includes(text)) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`ended without "${text}": ${seen}`);
    seen += decoder.decode(chunk.value);
  }
  reader.releaseLock();
  return seen;
};

const ssh = (): { pid: number; args: Array<string> } =>
  JSON.parse(readFileSync(join(directory, 'ssh.json'), 'utf8'));

const childPid = () =>
  Number(readFileSync(join(directory, 'child.pid'), 'utf8'));

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('holding the tunnel', () => {
  test('prints only the local URL on stdout and closes ssh on Ctrl-C', async () => {
    const child = spawnCli(['connect', 'postgres']);
    const stdout = await readUntil(child.stdout, '\n');
    const url = new URL(stdout.trim());
    expect(url.hostname).toBe('127.0.0.1');
    expect(decodeURIComponent(url.password)).toBe(PASSWORD);
    expect(url.search).toBe('?sslmode=require');
    const stderr = await readUntil(child.stderr, 'Ctrl-C');
    expect(stderr).not.toContain('postgresql:');
    expect(ssh().args.join(' ')).not.toContain('reader');
    child.kill('SIGINT');
    expect(await child.exited).toBe(130);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('--json prints one object', async () => {
    const child = spawnCli([
      '--json',
      '--env',
      'staging',
      'connect',
      'postgres',
      'main',
    ]);
    const document = JSON.parse(await readUntil(child.stdout, '\n'));
    expect(document).toEqual({
      name: 'main',
      engine: 'postgres',
      environment: 'staging',
      url: document.url,
      host: '127.0.0.1',
      port: Number(new URL(document.url).port),
      user: 'reader',
      database: 'app',
    });
    child.kill('SIGINT');
    await child.exited;
  });

  test('Ctrl-\\ closes ssh too', async () => {
    const child = spawnCli(['connect', 'postgres']);
    await readUntil(child.stderr, 'Ctrl-C');
    child.kill('SIGQUIT');
    expect(await child.exited).toBe(130);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('a dropped tunnel fails with the tunnel error', async () => {
    const child = spawnCli(['connect', 'postgres']);
    await readUntil(child.stderr, 'Ctrl-C');
    process.kill(ssh().pid, 'SIGUSR2');
    expect(await child.exited).toBe(1);
    await readUntil(child.stderr, 'the tunnel dropped');
  });
});

describe('running a command', () => {
  test('passes it the connection, its own arguments and its exit code', async () => {
    const result = await run(
      ['connect', 'postgres', '--', 'fake-psql', '--json', '--env', 'x', '--'],
      {
        FAKE_CHILD_CODE: '3',
        PGHOSTADDR: '10.0.0.1',
        PGSERVICE: 'other',
        PGAPPNAME: 'kept',
        PGSSLMODE: 'verify-full',
      },
    );
    expect(result.code).toBe(3);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    expect(report.args).toEqual(['--json', '--env', 'x', '--']);
    const port = report.env.PGPORT;
    expect(report.env).toEqual({
      DATABASE_URL: `postgresql://reader:p%40ss%20word@127.0.0.1:${port}/app?sslmode=require`,
      PGHOST: '127.0.0.1',
      PGPORT: port,
      PGUSER: 'reader',
      PGPASSWORD: PASSWORD,
      PGDATABASE: 'app',
      PGSSLMODE: 'require',
      PGAPPNAME: 'kept',
    });
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('a URL without sslmode leaves none for the command', async () => {
    const result = await run(['connect', 'postgres', '--', 'fake-psql'], {
      FAKE_URL: 'postgresql://reader:pw@db.railway.internal/app',
      PGSSLMODE: 'verify-full',
    });
    expect(JSON.parse(result.stdout).env.PGSSLMODE).toBeUndefined();
  });

  test('uses --port', async () => {
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: { data() {} },
    });
    const port = listener.port;
    const taken = await run([
      'connect',
      'postgres',
      '--port',
      String(port),
      '--',
      'fake-psql',
    ]);
    expect(taken.code).toBe(2);
    expect(taken.stderr).toContain(`can't listen on 127.0.0.1:${port}`);
    listener.stop(true);
    const free = await run([
      'connect',
      'postgres',
      'main',
      '--port',
      String(port),
      '--',
      'fake-psql',
    ]);
    expect(JSON.parse(free.stdout).env.PGPORT).toBe(String(port));
  });

  test('a command ended by a signal exits 128 + its number', async () => {
    const child = spawnCli(['connect', 'postgres', '--', 'fake-psql'], {
      FAKE_CHILD: 'die',
    });
    await readUntil(child.stdout, 'child ready');
    process.kill(childPid(), 'SIGKILL');
    expect(await child.exited).toBe(137);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('SIGTERM reaches the command, whose exit code is ours', async () => {
    const child = spawnCli(['connect', 'postgres', '--', 'fake-psql'], {
      FAKE_CHILD: 'wait',
    });
    await readUntil(child.stdout, 'child ready');
    child.kill('SIGTERM');
    expect(await child.exited).toBe(7);
    expect(isRunning(childPid())).toBe(false);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('without a terminal SIGINT is passed on', async () => {
    const child = spawnCli(['connect', 'postgres', '--', 'fake-psql'], {
      FAKE_CHILD: 'die',
    });
    await readUntil(child.stdout, 'child ready');
    child.kill('SIGINT');
    expect(await child.exited).toBe(130);
    expect(isRunning(childPid())).toBe(false);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('a dropped tunnel stops the command', async () => {
    const child = spawnCli(['connect', 'postgres', '--', 'fake-psql'], {
      FAKE_CHILD: 'wait',
    });
    await readUntil(child.stdout, 'child ready');
    process.kill(ssh().pid, 'SIGUSR2');
    expect(await child.exited).toBe(1);
    await readUntil(child.stderr, 'the tunnel dropped');
    expect(isRunning(childPid())).toBe(false);
  });
});

/** A real pseudo-terminal, so Ctrl-C is the terminal signalling the foreground process group. */
const inTerminal = (extra: Record<string, string>) => {
  let output = '';
  const child = Bun.spawn(cli(['connect', 'postgres', '--', 'fake-psql']), {
    env: environmentWith(extra),
    terminal: {
      cols: 200,
      rows: 24,
      data(_terminal, data) {
        output += new TextDecoder().decode(data);
      },
    },
  });
  const terminal = child.terminal;
  if (terminal === undefined) throw new Error('no terminal');
  const until = async (text: string) => {
    for (let attempt = 0; !output.includes(text); attempt++) {
      if (attempt > 200) throw new Error(`no "${text}" in: ${output}`);
      await Bun.sleep(25);
    }
  };
  return { child, terminal, until, output: () => output };
};

describe('in a terminal', () => {
  test('Ctrl-C reaches the command once and the session goes on', async () => {
    const session = inTerminal({ FAKE_CHILD: 'interactive' });
    await session.until('child ready tty=true');
    session.terminal.write('\x03');
    await session.until('interrupt 1');
    await Bun.sleep(200);
    expect(isRunning(ssh().pid)).toBe(true);
    session.terminal.write('hello\r');
    await session.until('read hello after 1');
    expect(await session.child.exited).toBe(0);
    expect(session.output()).not.toContain('interrupt 2');
    expect(session.output()).not.toContain('postgresql:');
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('Ctrl-C arrives once with stdin, stdout and stderr all redirected', async () => {
    const log = join(directory, 'redirected.log');
    const command = cli(['connect', 'postgres', '--', 'fake-psql']).join(' ');
    const child = Bun.spawn(
      ['sh', '-c', `exec ${command} </dev/null >${log} 2>&1`],
      {
        env: environmentWith({ FAKE_CHILD: 'count' }),
        terminal: { cols: 80, rows: 24 },
      },
    );
    const logged = async (text: string) => {
      for (let attempt = 0; attempt <= 200; attempt++) {
        if (existsSync(log) && readFileSync(log, 'utf8').includes(text)) return;
        await Bun.sleep(25);
      }
      throw new Error(`no "${text}" in ${log}`);
    };
    await logged('child ready');
    child.terminal?.write('\x03');
    await logged('interrupts 1');
    expect(await child.exited).toBe(0);
  });

  test('Ctrl-C that ends the command ends the tunnel too', async () => {
    const session = inTerminal({ FAKE_CHILD: 'die' });
    await session.until('child ready');
    session.terminal.write('\x03');
    expect(await session.child.exited).toBe(130);
    expect(isRunning(childPid())).toBe(false);
    expect(isRunning(ssh().pid)).toBe(false);
  });

  test('closing the terminal leaves neither the command nor ssh', async () => {
    const session = inTerminal({ FAKE_CHILD: 'die' });
    await session.until('child ready');
    session.terminal.close();
    await session.child.exited;
    await Bun.sleep(200);
    expect(isRunning(childPid())).toBe(false);
    expect(isRunning(ssh().pid)).toBe(false);
  });
});

describe('refused before Railway is called', () => {
  const refused = async (
    args: Array<string>,
    message: string,
    file = config,
  ) => {
    const result = await run(args, {}, file);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
    expect(existsSync(join(directory, 'railway.log'))).toBe(false);
    return result.stderr;
  };

  test('bad invocations', async () => {
    await refused(['connect', 'postgres', '--'], 'no command after `--`');
    await refused(
      ['--json', 'connect', 'postgres', '--', 'fake-psql'],
      '--json cannot',
    );
    await refused(['connect', 'postgres', '--port', '0'], '--port must be');
    await refused(['connect', 'postgres', '--port', '65536'], '--port must be');
    await refused(['connect', 'postgres', 'main', 'fake-psql'], 'fake-psql');
    await refused(
      ['connect', 'postgres', 'constructor'],
      'available databases in "app": main',
    );
    await refused(
      ['connect', 'postgres', '--identity', '/no/such/key'],
      '--identity: no file',
    );
    await refused(
      ['connect', 'postgres', '--', 'no-such-command'],
      'command not found: no-such-command',
    );
    const script = join(directory, 'not-executable.sh');
    writeFileSync(script, '#!/bin/sh\n');
    await refused(
      ['connect', 'postgres', '--', script],
      `cannot run ${script}`,
    );
  });

  test('which database', async () => {
    const two = writeConfig({ main: database(), other: database() });
    await refused(
      ['connect', 'postgres'],
      'available databases in "app": main, other',
      two,
    );
    for (const databases of [undefined, {}]) {
      const stderr = await refused(
        ['connect', 'postgres'],
        'has no databases configured',
        writeConfig(databases),
      );
      expect(stderr).toContain('"engine": "postgres"');
      expect(stderr).not.toContain('available services');
    }
  });

  test('only Railway Postgres is accepted', async () => {
    for (const extra of [
      { engine: 'redis' },
      { provider: 'vercel' },
      { variable: 'DATABASE_URL' },
    ]) {
      await refused(
        ['connect', 'postgres'],
        'databases',
        writeConfig({ main: database(extra) }),
      );
    }
  });
});

describe('Railway', () => {
  test('a database with no read-only user is refused without using the read-write URL', async () => {
    const result = await run(['connect', 'postgres'], { FAKE_URL: '' });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('READONLY_DATABASE_URL');
    expect(result.stderr).not.toContain(WRITE_SECRET);
    expect(existsSync(join(directory, 'ssh.json'))).toBe(false);
  });

  test('an unusable URL is reported without its contents', async () => {
    for (const url of [
      'not a url secret-value',
      'postgresql://reader:secret-value@public.example.com:5432/app',
      'postgresql://reader:secret-value%zz@db.railway.internal:5432/app',
    ]) {
      const result = await run(
        ['connect', 'postgres'],
        { FAKE_URL: url },
        config,
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('secret-value');
      expect(existsSync(join(directory, 'ssh.json'))).toBe(false);
    }
  });

  test('a database without railway.auth says so, in terms of databases', async () => {
    const result = await run(
      ['connect', 'postgres'],
      {},
      writeConfig({ main: database() }, {}),
    );
    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      'has Railway databases but no railway.auth',
    );
  });

  test('the repo traces.json provides databases', async () => {
    const repo = mkdtempSync(join(directory, 'repo-'));
    writeFileSync(
      join(repo, 'traces.json'),
      JSON.stringify({
        railway: { auth: 'cli' },
        services: { web: { otelService: 'web' } },
        databases: { main: database() },
      }),
    );
    const child = Bun.spawn(
      ['bun', main, 'connect', 'postgres', '--', 'fake-psql'],
      {
        cwd: repo,
        stdout: 'pipe',
        stderr: 'pipe',
        env: environmentWith({}),
      },
    );
    expect(await child.exited).toBe(0);
    expect(await child.stdout.text()).toContain('"PGUSER":"reader"');
  });
});
