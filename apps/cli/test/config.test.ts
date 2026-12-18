import { describe, expect, test } from 'bun:test';
import { BunServices } from '@effect/platform-bun';
import { Effect } from 'effect';
import {
  decodeConfig,
  defaultConfigPath,
  hasLogProvider,
  queriedServiceName,
  readConfig,
  traceSourceName,
  traceSources,
} from '#/config.ts';

const decode = (value: unknown) =>
  Effect.runPromise(
    decodeConfig('/cfg.json', JSON.stringify(value)).pipe(Effect.result),
  );

const valid = {
  projects: {
    app: {
      matcher: { type: 'git', repo: 'acme/app' },
      services: {
        web: { provider: 'vercel', project: 'app-web', team: 'acme' },
        api: {
          provider: 'railway',
          project: 'proj-id',
          service: 'api',
          environment: 'production',
        },
      },
    },
  },
};

describe('config decode', () => {
  test('accepts a vercel and a railway service', async () => {
    const result = await decode(valid);
    expect(result._tag).toBe('Success');
  });

  describe('railway.auth', () => {
    const withRailway = (railway: unknown) =>
      decode({
        projects: { app: { ...valid.projects.app, railway } },
      });

    test('accepts a keychain ref', async () => {
      const result = await withRailway({ auth: { keychain: 'app.railway' } });
      expect(result._tag).toBe('Success');
    });

    test('accepts an env ref', async () => {
      const result = await withRailway({ auth: { env: 'RAILWAY_API_TOKEN' } });
      expect(result._tag).toBe('Success');
    });

    test('accepts "cli"', async () => {
      const result = await withRailway({ auth: 'cli' });
      expect(result._tag).toBe('Success');
    });

    test('rejects any other string, including a literal token', async () => {
      for (const auth of ['abc', 'CLI', '']) {
        const result = await withRailway({ auth });
        expect(result._tag).toBe('Failure');
      }
    });

    test('rejects the old `token` key', async () => {
      const result = await withRailway({ token: { keychain: 'app.railway' } });
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure')
        expect(result.failure.message).toContain('token');
    });

    test('rejects unknown keys', async () => {
      const result = await withRailway({
        auth: { keychain: 'app.railway' },
        region: 'x',
      });
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure')
        expect(result.failure.message).toContain('region');
    });
  });

  test('rejects excess properties with the offending key', async () => {
    const result = await decode({
      projects: {
        app: {
          ...valid.projects.app,
          services: {
            web: { provider: 'vercel', project: 'p', region: 'iad1' },
          },
        },
      },
    });
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure')
      expect(result.failure.message).toContain('region');
  });

  test('rejects a service without a provider', async () => {
    const result = await decode({
      projects: {
        app: {
          matcher: valid.projects.app.matcher,
          services: { web: { project: 'p' } },
        },
      },
    });
    expect(result._tag).toBe('Failure');
  });

  test('rejects railway services missing the service name', async () => {
    const result = await decode({
      projects: {
        app: {
          matcher: valid.projects.app.matcher,
          services: { api: { provider: 'railway', project: 'p' } },
        },
      },
    });
    expect(result._tag).toBe('Failure');
  });

  test('rejects relative path matchers', async () => {
    const result = await decode({
      projects: {
        app: {
          matcher: { type: 'path', path: 'code/app' },
          services: { web: { provider: 'vercel', project: 'p' } },
        },
      },
    });
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure.message).toContain('absolute');
    }
  });

  test('rejects a project with no services', async () => {
    const result = await decode({
      projects: { app: { matcher: valid.projects.app.matcher, services: {} } },
    });
    expect(result._tag).toBe('Failure');
  });

  test('rejects names with spaces', async () => {
    const result = await decode({
      projects: {
        'my app': {
          matcher: valid.projects.app.matcher,
          services: { web: { provider: 'vercel', project: 'p' } },
        },
      },
    });
    expect(result._tag).toBe('Failure');
  });

  test('reports malformed JSON as a config error carrying the path', async () => {
    const result = await Effect.runPromise(
      decodeConfig('/cfg.json', '{nope').pipe(Effect.result),
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure')
      expect(result.failure.path).toBe('/cfg.json');
  });
});

describe('config error hints', () => {
  test('a missing file points at traces init and names the path to create', async () => {
    const path = '/nonexistent/traces/config.json';
    const result = await Effect.runPromise(
      readConfig(path).pipe(Effect.provide(BunServices.layer), Effect.result),
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure.hint).toContain('`traces init`');
      expect(result.failure.hint).toContain(`create ${path}`);
    }
  });

  test('a bad field is named, and the hint does not say to create the file', async () => {
    const result = await decode({
      projects: {
        app: {
          matcher: valid.projects.app.matcher,
          tracing: { provider: 'jaeger', url: 'not a url' },
          services: { web: { provider: 'vercel', project: 'p' } },
        },
      },
    });
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure.hint).toContain('projects.app.tracing.url');
      expect(result.failure.hint).not.toContain('create the file');
    }
  });

  test('malformed JSON points at the syntax', async () => {
    const result = await Effect.runPromise(
      decodeConfig('/cfg.json', '{nope').pipe(Effect.result),
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure.hint).toContain('JSON syntax');
    }
  });
});

const project = (extra: Record<string, unknown>) => ({
  projects: {
    app: {
      matcher: valid.projects.app.matcher,
      services: { web: { provider: 'vercel', project: 'p' } },
      ...extra,
    },
  },
});

describe('config decode: tracing', () => {
  test('accepts literal, env and keychain header values', async () => {
    const result = await decode(
      project({
        tracing: {
          provider: 'jaeger',
          url: 'https://api.example.com/~/jaeger',
          headers: {
            'X-Literal': 'abc',
            'X-Env': { env: 'JAEGER_TOKEN' },
            'X-API-Key': { keychain: 'app.jaeger' },
          },
        },
      }),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      const tracing = result.success.projects.app?.tracing;
      expect(
        tracing !== undefined && 'headers' in tracing && tracing.headers,
      ).toEqual({
        'X-Literal': 'abc',
        'X-Env': { env: 'JAEGER_TOKEN' },
        'X-API-Key': { keychain: 'app.jaeger' },
      });
    }
  });

  test('headers are optional', async () => {
    const result = await decode(
      project({
        tracing: { provider: 'jaeger', url: 'http://localhost:16686' },
      }),
    );
    expect(result._tag).toBe('Success');
  });

  test.each([
    'not a url',
    '/relative/path',
    'ftp://host/x',
    'localhost:16686',
    '',
  ])('rejects tracing.url %p', async (url) => {
    const result = await decode(
      project({ tracing: { provider: 'jaeger', url } }),
    );
    expect(result._tag).toBe('Failure');
  });

  test('names the offending field for a bad url', async () => {
    const result = await decode(
      project({ tracing: { provider: 'jaeger', url: 'nope' } }),
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure.message).toContain('absolute http(s) URL');
    }
  });

  test.each([
    ['both env and keychain', { env: 'A', keychain: 'b' }],
    ['an unknown key', { vault: 'x' }],
    ['an empty keychain name', { keychain: '' }],
    ['a number', 5],
  ])('rejects a header value with %s', async (_label, value) => {
    const result = await decode(
      project({
        tracing: {
          provider: 'jaeger',
          url: 'https://j.example.com',
          headers: { 'X-API-Key': value },
        },
      }),
    );
    expect(result._tag).toBe('Failure');
  });

  test('rejects an invalid header name and an unknown provider', async () => {
    const badName = await decode(
      project({
        tracing: {
          provider: 'jaeger',
          url: 'https://j.example.com',
          headers: { 'X API Key': 'v' },
        },
      }),
    );
    expect(badName._tag).toBe('Failure');
    const badProvider = await decode(
      project({ tracing: { provider: 'tempo', url: 'https://j.example.com' } }),
    );
    expect(badProvider._tag).toBe('Failure');
  });
});

const jaeger = (url: string) => ({ provider: 'jaeger' as const, url });

const failureOf = async (value: unknown) => {
  const result = await decode(value);
  if (result._tag === 'Success') throw new Error('expected a decode failure');
  return result.failure;
};

describe('config decode: named trace sources', () => {
  const tracing = {
    main: jaeger('https://main.example.com'),
    staging: jaeger('https://staging.example.com'),
  };

  const withServices = (
    services: Record<string, unknown>,
    extra: Record<string, unknown> = { tracing },
  ) => project({ services, ...extra });

  test('accepts a map of named sources bound per service', async () => {
    const result = await decode(
      withServices({
        web: { provider: 'vercel', project: 'p', tracing: 'main' },
        api: { otelService: 'api', tracing: 'staging' },
      }),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      expect(traceSources(result.success.projects.app?.tracing)).toEqual(
        tracing,
      );
    }
  });

  test('the single form normalizes to one source named default', async () => {
    const result = await decode(
      project({ tracing: jaeger('http://localhost:16686') }),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      expect(traceSources(result.success.projects.app?.tracing)).toEqual({
        default: jaeger('http://localhost:16686'),
      });
    }
  });

  test('no tracing means no sources', () => {
    expect(traceSources(undefined)).toEqual({});
  });

  test('a one-source map needs no binding, and a service may still name it', async () => {
    const one = { main: jaeger('https://main.example.com') };
    const result = await decode(
      withServices(
        {
          web: { provider: 'vercel', project: 'p' },
          api: { provider: 'vercel', project: 'q', tracing: 'main' },
        },
        { tracing: one },
      ),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      const app = result.success.projects.app;
      const web = app?.services.web;
      expect(web && traceSourceName(app?.tracing, web)).toBe('main');
    }
  });

  test('a single-form service may name the default source', async () => {
    const result = await decode(
      project({
        tracing: jaeger('http://localhost:16686'),
        services: { web: { otelService: 'web', tracing: 'default' } },
      }),
    );
    expect(result._tag).toBe('Success');
  });

  test('traceSourceName prefers the named source, then the only one', () => {
    const web = { provider: 'vercel', project: 'p' } as const;
    expect(traceSourceName(tracing, { ...web, tracing: 'staging' })).toBe(
      'staging',
    );
    expect(traceSourceName(jaeger('http://j'), web)).toBe('default');
    expect(traceSourceName({ main: tracing.main }, web)).toBe('main');
    expect(traceSourceName(undefined, web)).toBeUndefined();
  });

  test('a service naming an undeclared source reports services.<name>.tracing', async () => {
    const failure = await failureOf(
      withServices({ api: { otelService: 'api', tracing: 'nope' } }),
    );
    expect(failure.message).toContain('names trace source "nope"');
    expect(failure.hint).toContain('services.api.tracing');
  });

  test('a service setting tracing without project sources reports its path', async () => {
    const failure = await failureOf(
      withServices({ api: { otelService: 'api', tracing: 'main' } }, {}),
    );
    expect(failure.message).toContain('the project has no `tracing`');
    expect(failure.hint).toContain('services.api.tracing');
  });

  test('an unbound service in a multi-source project reports its path', async () => {
    const failure = await failureOf(
      withServices({
        web: { otelService: 'web', tracing: 'main' },
        api: { otelService: 'api' },
      }),
    );
    expect(failure.message).toContain(
      'service "api" must name its trace source',
    );
    expect(failure.hint).toContain('services.api.tracing');
  });

  test('rejects an empty source map', async () => {
    const failure = await failureOf(
      withServices({ web: { otelService: 'w' } }, { tracing: {} }),
    );
    expect(failure.message).toContain('at least one source');
  });

  test('rejects an invalid source name', async () => {
    const failure = await failureOf(
      withServices(
        { web: { otelService: 'w' } },
        { tracing: { 'bad name': jaeger('https://j.example.com') } },
      ),
    );
    expect(failure.message).toContain('bad name');
  });

  test('a bad source inside a map is rejected', async () => {
    const failure = await failureOf(
      withServices(
        { web: { otelService: 'w' } },
        {
          tracing: {
            main: { provider: 'tempo', url: 'https://j.example.com' },
          },
        },
      ),
    );
    expect(failure.message).toContain('main');
  });
});

describe('config decode: railway trace source', () => {
  const railway = {
    provider: 'railway' as const,
    project: 'df361d61-2d2a-4838-9295-cd227871305b',
    environment: 'production',
  };

  test('the single form is a source named default, environment optional', async () => {
    for (const source of [
      railway,
      { provider: 'railway' as const, project: 'p' },
    ]) {
      const result = await decode(project({ tracing: source }));
      expect(result._tag).toBe('Success');
      if (result._tag === 'Success') {
        expect(traceSources(result.success.projects.app?.tracing)).toEqual({
          default: source,
        });
      }
    }
  });

  test('a map mixes jaeger and railway sources', async () => {
    const tracing = {
      main: { provider: 'jaeger' as const, url: 'https://j.example.com' },
      rw: railway,
    };
    const result = await decode(
      project({
        tracing,
        services: {
          web: { provider: 'vercel', project: 'p', tracing: 'main' },
          api: { otelService: 'api', tracing: 'rw' },
        },
      }),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      expect(traceSources(result.success.projects.app?.tracing)).toEqual(
        tracing,
      );
    }
  });

  test('rejects a missing project and fields of another provider', async () => {
    for (const source of [
      { provider: 'railway' },
      { provider: 'railway', project: '' },
      { provider: 'railway', project: 'p', url: 'https://j.example.com' },
      { provider: 'railway', project: 'p', headers: { 'X-Key': 'v' } },
      { provider: 'jaeger', url: 'https://j.example.com', project: 'p' },
    ]) {
      const result = await decode(project({ tracing: source }));
      expect(result._tag).toBe('Failure');
    }
  });
});

describe('config decode: otelService and trace-only services', () => {
  const withServices = (services: Record<string, unknown>) => ({
    projects: { app: { matcher: valid.projects.app.matcher, services } },
  });

  test('otelService is optional on provider services', async () => {
    const result = await decode(
      withServices({
        web: { provider: 'vercel', project: 'p', otelService: 'app-web' },
        api: { provider: 'railway', project: 'p', service: 'api' },
      }),
    );
    expect(result._tag).toBe('Success');
  });

  test('an entry with only otelService is a trace-only service', async () => {
    const result = await decode(
      withServices({
        web: { provider: 'vercel', project: 'p' },
        x: { otelService: 'x-data' },
      }),
    );
    expect(result._tag).toBe('Success');
    if (result._tag === 'Success') {
      const entry = result.success.projects.app?.services.x;
      expect(entry !== undefined && hasLogProvider(entry)).toBe(false);
      expect(entry?.otelService).toBe('x-data');
    }
  });

  test('the queried service name defaults to the service key', () => {
    expect(
      queriedServiceName('web', { provider: 'vercel', project: 'p' }, 'jaeger'),
    ).toBe('web');
    expect(
      queriedServiceName(
        'web',
        { provider: 'vercel', project: 'p', otelService: 'app-web' },
        'jaeger',
      ),
    ).toBe('app-web');
  });

  test('a Railway service on a Railway source is queried by its Railway service name', () => {
    const railway = {
      provider: 'railway',
      project: 'p',
      service: 'web-api',
    } as const;
    expect(queriedServiceName('web', railway, 'railway')).toBe('web-api');
    expect(
      queriedServiceName('web', { ...railway, otelService: 'x' }, 'railway'),
    ).toBe('x');
    expect(queriedServiceName('web', railway, 'jaeger')).toBe('web');
    expect(queriedServiceName('web', railway, undefined)).toBe('web');
    expect(
      queriedServiceName(
        'web',
        { provider: 'vercel', project: 'p' },
        'railway',
      ),
    ).toBe('web');
  });

  test('rejects a trace-only entry that carries provider fields or is empty', async () => {
    for (const entry of [
      { otelService: 'x', project: 'p' },
      { otelService: '' },
      {},
    ]) {
      const result = await decode(withServices({ x: entry }));
      expect(result._tag).toBe('Failure');
    }
  });
});

describe('default config path', () => {
  test('uses XDG_CONFIG_HOME when set', () => {
    expect(defaultConfigPath('/home/u', '/xdg')).toBe(
      '/xdg/traces/config.json',
    );
  });

  test('falls back to ~/.config', () => {
    expect(defaultConfigPath('/home/u')).toBe(
      '/home/u/.config/traces/config.json',
    );
  });
});
