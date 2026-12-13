import * as crypto from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { GithubAppService, GITHUB_APP_PROVIDER } from './github-app.service';
import {
  filterGithubRepositories,
  normalizeGithubRepository,
} from './github-utils';

jest.mock('@clerk/clerk-sdk-node', () => ({
  clerkClient: {
    users: {
      getUserOauthAccessToken: jest.fn(),
    },
  },
}));

import { clerkClient } from '@clerk/clerk-sdk-node';

describe('GithubAppService (Option A OAuth + Option B GitHub App)', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });

  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  let prisma: {
    externalProviderConnection: {
      findUnique: jest.Mock;
      upsert: jest.Mock;
      deleteMany: jest.Mock;
    };
    externalProviderOAuthState: {
      create: jest.Mock;
      findUnique: jest.Mock;
      delete: jest.Mock;
    };
  };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      GITHUB_APP_ID: '123456',
      GITHUB_APP_SLUG: 'aetherhost-deploy',
      GITHUB_APP_PRIVATE_KEY: privateKey,
    };
    prisma = {
      externalProviderConnection: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      externalProviderOAuthState: {
        create: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue(null),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    (clerkClient.users.getUserOauthAccessToken as jest.Mock).mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  it('signs a valid RS256 GitHub App JWT verifiable with the public key', () => {
    const service = new GithubAppService(prisma as never);
    const jwt = service.createAppJwt(1_700_000_000);
    const [headerB64, payloadB64, sigB64] = jwt.split('.');

    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({
      iat: 1_699_999_940,
      exp: 1_700_000_540,
      iss: '123456',
    });

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'))).toBe(true);
  });

  it('generates a CSRF-protected install URL and rejects cross-tenant callback state', async () => {
    const service = new GithubAppService(prisma as never);
    const { url } = await service.createInstallUrl('tenant_a');

    expect(url).toContain('https://github.com/apps/aetherhost-deploy/installations/new?state=');
    expect(prisma.externalProviderOAuthState.create).toHaveBeenCalledTimes(1);

    const savedStateHash =
      prisma.externalProviderOAuthState.create.mock.calls[0][0].data.stateHash;
    const rawState = new URL(url).searchParams.get('state')!;

    prisma.externalProviderOAuthState.findUnique.mockResolvedValue({
      id: 'state_1',
      tenantId: 'tenant_a',
      provider: GITHUB_APP_PROVIDER,
      stateHash: savedStateHash,
      expiresAt: new Date(Date.now() + 60_000),
    });

    // Tenant B must not be able to hijack Tenant A's installation callback
    await expect(
      service.completeInstallation('tenant_b', '99999', rawState),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.externalProviderOAuthState.delete).not.toHaveBeenCalled();
  });

  it('completes installation callback, consumes state, and persists ExternalProviderConnection', async () => {
    const service = new GithubAppService(prisma as never);
    const { url } = await service.createInstallUrl('tenant_a');
    const rawState = new URL(url).searchParams.get('state')!;
    const savedStateHash =
      prisma.externalProviderOAuthState.create.mock.calls[0][0].data.stateHash;

    prisma.externalProviderOAuthState.findUnique.mockResolvedValue({
      id: 'state_1',
      tenantId: 'tenant_a',
      provider: GITHUB_APP_PROVIDER,
      stateHash: savedStateHash,
      expiresAt: new Date(Date.now() + 60_000),
    });

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: 77777,
        account: { login: 'Emjaay20', type: 'User' },
        repository_selection: 'selected',
        html_url: 'https://github.com/settings/installations/77777',
      }),
    }) as never;

    const info = await service.completeInstallation('tenant_a', '77777', rawState);
    expect(info).toEqual({
      installationId: 77777,
      accountLogin: 'Emjaay20',
      accountType: 'User',
      repositorySelection: 'selected',
      manageUrl: 'https://github.com/settings/installations/77777',
    });
    expect(prisma.externalProviderOAuthState.delete).toHaveBeenCalledWith({
      where: { id: 'state_1' },
    });
    expect(prisma.externalProviderConnection.upsert).toHaveBeenCalledTimes(1);
  });

  it('prefers GitHub App installation token and lists installation repositories', async () => {
    const service = new GithubAppService(prisma as never);
    prisma.externalProviderConnection.findUnique.mockResolvedValue({
      status: 'connected',
      teamId: '88888',
      tokenPayload: {
        installationId: 88888,
        accountLogin: 'Emjaay20',
        accountType: 'User',
        repositorySelection: 'selected',
      },
    });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          token: 'ghs_short_lived_install_token',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          repositories: [
            {
              id: 1,
              name: 'Nexus-Integration',
              full_name: 'Emjaay20/Nexus-Integration',
              owner: { login: 'Emjaay20', avatar_url: 'https://avatars.example/1' },
              private: true,
              default_branch: 'main',
              html_url: 'https://github.com/Emjaay20/Nexus-Integration',
              clone_url: 'https://github.com/Emjaay20/Nexus-Integration.git',
              description: 'Electronics procurement platform',
              language: 'TypeScript',
              pushed_at: '2026-12-10T10:00:00Z',
            },
          ],
        }),
      }) as never;

    const result = await service.listRepositoriesForTenant('tenant_a', 'nexus');
    expect(result.connected).toBe(true);
    expect(result.mode).toBe('github_app');
    expect(result.repos).toHaveLength(1);
    expect(result.repos[0].fullName).toBe('Emjaay20/Nexus-Integration');
    expect(result.repos[0].private).toBe(true);
  });

  it('falls back to Clerk GitHub OAuth (Option A) when no GitHub App installation exists', async () => {
    delete process.env.GITHUB_APP_ID;
    const service = new GithubAppService(prisma as never);
    (clerkClient.users.getUserOauthAccessToken as jest.Mock).mockResolvedValue({
      data: [{ token: 'gho_clerk_oauth_token' }],
    });

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: 2,
          name: 'AetherHost',
          full_name: 'Emjaay20/AetherHost',
          owner: { login: 'Emjaay20', avatar_url: '' },
          private: false,
          default_branch: 'main',
          html_url: 'https://github.com/Emjaay20/AetherHost',
          language: 'Rust',
          pushed_at: '2026-12-13T12:00:00Z',
        },
      ],
    }) as never;

    const result = await service.listRepositoriesForTenant('tenant_a');
    expect(result.connected).toBe(true);
    expect(result.mode).toBe('oauth');
    expect(result.githubAppConfigured).toBe(false);
    expect(result.repos).toHaveLength(1);
    expect(result.repos[0].name).toBe('AetherHost');
  });

  it('normalizes and filters repository items cleanly', () => {
    const repo = normalizeGithubRepository({
      id: 42,
      name: 'demo-app',
      full_name: 'acme/demo-app',
      html_url: 'https://github.com/acme/demo-app',
      private: false,
      language: 'Go',
    });
    expect(repo).not.toBeNull();
    expect(filterGithubRepositories([repo!], 'go')).toHaveLength(1);
    expect(filterGithubRepositories([repo!], 'python')).toHaveLength(0);
  });
});
