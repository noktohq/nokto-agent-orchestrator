import { describe, expect, it } from 'vitest';
import {
  buildContainerArgv,
  codexWriteBlocker,
  containerEnv,
  CONTAINER_HOME,
  DEFAULT_ALLOW_HOSTS,
  loadSandboxSettings,
  type ContainerSpec,
} from '../../src/sandbox/docker.js';
import { SandboxUnavailableError } from '../../src/sandbox/runner.js';
import { buildSanitizedConfig, parseConfigList } from '../../src/sandbox/gitConfig.js';

function spec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    name: 'nokto-t-agent-1',
    image: 'nokto-agent-sandbox:latest',
    user: '1000:1000',
    network: 'nokto-t-abc',
    workdir: '/wt/t-1',
    mounts: [
      { source: '/wt/t-1', target: '/wt/t-1', readOnly: false },
      { source: '/repo/.git', target: '/repo/.git', readOnly: true },
    ],
    env: { HOME: CONTAINER_HOME, CI: '1' },
    passEnv: ['ANTHROPIC_API_KEY'],
    labels: { 'nokto.sandbox': '1' },
    pidsLimit: 512,
    command: ['claude', '-p', '--hei'],
    stdin: false,
    ...overrides,
  };
}

/** Verdien etter en flagg (første forekomst). */
function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

describe('buildContainerArgv', () => {
  it('setter isolasjonsflaggene', () => {
    const argv = buildContainerArgv(spec());
    expect(argv.slice(0, 2)).toEqual(['run', '--rm']);
    expect(flag(argv, '--pull')).toBe('never');
    expect(argv).toContain('--init');
    expect(argv).toContain('--read-only');
    expect(flag(argv, '--cap-drop')).toBe('ALL');
    expect(flag(argv, '--security-opt')).toBe('no-new-privileges');
    expect(flag(argv, '--pids-limit')).toBe('512');
    expect(flag(argv, '--network')).toBe('nokto-t-abc');
    expect(flag(argv, '--user')).toBe('1000:1000');
    expect(flag(argv, '--workdir')).toBe('/wt/t-1');
    expect(argv).not.toContain('--privileged');
    expect(argv.filter((a) => a.startsWith(`${CONTAINER_HOME}:`))).toHaveLength(1);
  });

  it('monterer bare det som er gitt, med readonly der det er bedt om', () => {
    const argv = buildContainerArgv(spec());
    const mounts = argv.filter((_, i) => argv[i - 1] === '--mount');
    expect(mounts).toEqual([
      'type=bind,source=/wt/t-1,target=/wt/t-1',
      'type=bind,source=/repo/.git,target=/repo/.git,readonly',
    ]);
  });

  it('hemmeligheter står bare som navn i argv', () => {
    const argv = buildContainerArgv(spec());
    const envs = argv.filter((_, i) => argv[i - 1] === '--env');
    expect(envs).toEqual(['CI=1', `HOME=${CONTAINER_HOME}`, 'ANTHROPIC_API_KEY']);
  });

  it('kommandoen står etter imaget, så docker aldri tolker den som flagg', () => {
    const argv = buildContainerArgv(spec());
    const at = argv.indexOf('nokto-agent-sandbox:latest');
    expect(argv.slice(at + 1)).toEqual(['claude', '-p', '--hei']);
    expect(buildContainerArgv(spec({ stdin: true }))).toContain('--interactive');
  });

  it('avviser stier, image, bruker og navn som kan bryte argumentene', () => {
    const bad: Array<Partial<ContainerSpec>> = [
      { mounts: [{ source: '/a,readonly=false', target: '/a', readOnly: false }] },
      { mounts: [{ source: 'relativ', target: '/a', readOnly: false }] },
      { workdir: '/a"b' },
      { image: '--privileged' },
      { user: 'root' },
      { passEnv: ['A=B'] },
      { command: [] },
    ];
    for (const b of bad) {
      expect(() => buildContainerArgv(spec(b))).toThrow(SandboxUnavailableError);
    }
  });
});

describe('containerEnv', () => {
  it('sender all trafikk via proxyen, og agenten får ikke-essensiell trafikk av', () => {
    const agent = containerEnv('agent');
    expect(agent.HTTPS_PROXY).toBe('http://egress:3128');
    expect(agent.https_proxy).toBe('http://egress:3128');
    expect(agent.NODE_USE_ENV_PROXY).toBe('1');
    expect(agent.HOME).toBe(CONTAINER_HOME);
    expect(agent.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    const verify = containerEnv('verify');
    expect(verify.CI).toBe('1');
    expect(verify.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
  });
});

describe('loadSandboxSettings', () => {
  it('standard: modell-API-ene og npm, eget image', () => {
    const s = loadSandboxSettings({});
    expect(s.image).toBe('nokto-agent-sandbox:latest');
    expect(s.allowHosts).toEqual([...DEFAULT_ALLOW_HOSTS]);
    expect(s.dockerBin).toBe('docker');
    expect(s.user).toBeUndefined();
  });

  it('ekstra verter legges til; jokertegn og ugyldige verdier avvises', () => {
    const s = loadSandboxSettings({
      AGENT_SANDBOX_ALLOW_HOSTS: 'Pypi.org, files.pythonhosted.org:443',
    });
    expect(s.allowHosts).toContain('pypi.org');
    expect(s.allowHosts).toContain('files.pythonhosted.org:443');
    for (const env of [
      { AGENT_SANDBOX_ALLOW_HOSTS: '*.example.com' },
      { AGENT_SANDBOX_ALLOW_HOSTS: 'example.com:99999' },
      { AGENT_SANDBOX_IMAGE: '--privileged' },
      { AGENT_SANDBOX_USER: 'root' },
      { AGENT_SANDBOX_EGRESS_UPSTREAM: 'socks5://x:1' },
      { AGENT_SANDBOX_PIDS_LIMIT: '1' },
    ]) {
      expect(() => loadSandboxSettings(env)).toThrow(SandboxUnavailableError);
    }
  });
});

describe('sanert git-konfig', () => {
  const raw = [
    'core.repositoryformatversion\n1',
    'core.filemode\ntrue',
    'core.bare\nfalse',
    'core.hookspath\n/tmp/hooks',
    'core.sshcommand\nssh -i ~/.ssh/id',
    'remote.origin.url\nhttps://x-access-token:' + 'ghs_hemmelig@github.com/o/r',
    'http.https://github.com/.extraheader\nAUTHORIZATION: basic ' + 'aGVtbWVsaWc=',
    'credential.helper\nstore',
    'url.ssh://git@github.com/.insteadof\nhttps://github.com/',
    'include.path\n/home/u/.gitconfig-ekstra',
    'filter.lfs.clean\ngit-lfs clean -- %f',
    'extensions.objectformat\nsha256',
    'extensions.worktreeconfig\ntrue',
    'core.symlinks',
  ].join('\0');

  it('beholder bare formatnøkler og fjerner remotes, legitimasjon, filtre og includes', () => {
    const out = buildSanitizedConfig(parseConfigList(`${raw}\0`));
    expect(out).toBe(
      '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\tsymlinks = true\n' +
        '[extensions]\n\tobjectformat = sha256\n'
    );
    expect(out).not.toMatch(/ghs_|extraheader|credential|insteadof|include|filter|worktreeconfig/i);
  });

  it('feiler lukket uten repositoryformatversion', () => {
    expect(() => buildSanitizedConfig(parseConfigList('core.bare\nfalse\0'))).toThrow();
  });
});

describe('codexWriteBlocker', () => {
  const bwrap =
    'bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.';

  it('gjenkjenner at bubblewrap ikke starter, også med andre linjer i stderr', () => {
    const out = codexWriteBlocker({ ok: false, stderr: `(node:7) Warning: x\n${bwrap}\n` });
    expect(out).toMatch(/kan ikke endre filer/);
    expect(out).toContain('No permissions to create a new namespace');
    expect(out).not.toContain('Warning');
  });

  it('en vellykket probe eller en ukjent feil blokkerer ikke Codex', () => {
    expect(codexWriteBlocker({ ok: true, stderr: bwrap })).toBeNull();
    expect(
      codexWriteBlocker({ ok: false, stderr: "error: unrecognized subcommand 'sandbox'" })
    ).toBeNull();
  });
});
