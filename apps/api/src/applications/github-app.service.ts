import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  GithubRepositoryItem,
  filterGithubRepositories,
  getGithubToken,
  listGithubOAuthRepositories,
  normalizeGithubRepository,
} from './github-utils';

export const GITHUB_APP_PROVIDER = 'github_app';
const STATE_TTL_MS = 15 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export interface GithubAppInstallationInfo {
  installationId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  manageUrl: string;
}

export interface GithubRepositoriesResponse {
  connected: boolean;
  mode: 'github_app' | 'oauth' | 'none';
  githubAppConfigured: boolean;
  installation: GithubAppInstallationInfo | null;
  repos: GithubRepositoryItem[];
  error?: string;
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function hashState(rawState: string): string {
  return crypto.createHash('sha256').update(rawState, 'utf8').digest('hex');
}

@Injectable()
export class GithubAppService {
  private readonly logger = new Logger(GithubAppService.name);
  private readonly tokenCache = new Map<number, CachedInstallationToken>();

  constructor(private readonly prisma: PrismaService) {}

  private getConfig(): { appId: string; slug: string; privateKeyPem: string } | null {
    const appId = process.env.GITHUB_APP_ID?.trim() || '';
    const slug = process.env.GITHUB_APP_SLUG?.trim() || '';
    let privateKeyPem = process.env.GITHUB_APP_PRIVATE_KEY?.trim() || '';
    const privateKeyB64 = process.env.GITHUB_APP_PRIVATE_KEY_BASE64?.trim() || '';

    if (!privateKeyPem && privateKeyB64) {
      privateKeyPem = Buffer.from(privateKeyB64, 'base64').toString('utf8').trim();
    }
    if (privateKeyPem.includes('\\n')) {
      privateKeyPem = privateKeyPem.replace(/\\n/g, '\n');
    }

    if (!appId || !slug || !privateKeyPem) {
      return null;
    }
    return { appId, slug, privateKeyPem };
  }

  isConfigured(): boolean {
    return this.getConfig() !== null;
  }

  /**
   * Creates a standard RS256 GitHub App JWT (valid for 9 minutes, -60s clock drift).
   */
  createAppJwt(nowSec = Math.floor(Date.now() / 1000)): string {
    const cfg = this.getConfig();
    if (!cfg) {
      throw new BadRequestException('GitHub App is not configured on this AetherHost instance.');
    }

    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iat: nowSec - 60,
        exp: nowSec + 540,
        iss: cfg.appId,
      }),
    );
    const signingInput = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = base64UrlEncode(signer.sign(cfg.privateKeyPem));
    return `${signingInput}.${signature}`;
  }

  /**
   * Mints and caches a short-lived (1 hour) GitHub App installation access token.
   */
  async mintInstallationToken(installationId: number): Promise<string | null> {
    if (!this.isConfigured()) return null;

    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
      return cached.token;
    }

    try {
      const appJwt = this.createAppJwt();
      const res = await fetch(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${appJwt}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'AetherHost-API',
          },
          signal: AbortSignal.timeout(10_000),
        },
      );

      if (!res.ok) {
        this.logger.warn(
          `Failed to mint installation token for installation ${installationId}: HTTP ${res.status}`,
        );
        return null;
      }

      const data = (await res.json()) as { token?: string; expires_at?: string };
      if (!data.token) return null;

      const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : NaN;
      const expiresAtMs = Number.isFinite(parsedExpiry)
        ? parsedExpiry
        : Date.now() + 55 * 60 * 1000;

      this.tokenCache.set(installationId, { token: data.token, expiresAtMs });
      return data.token;
    } catch (err) {
      this.logger.warn(
        `Error minting installation token for ${installationId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async getTenantInstallation(tenantId: string): Promise<GithubAppInstallationInfo | null> {
    const conn = await this.prisma.externalProviderConnection.findUnique({
      where: {
        tenantId_provider: {
          tenantId,
          provider: GITHUB_APP_PROVIDER,
        },
      },
    });
    if (!conn || conn.status !== 'connected') return null;

    const payload = (conn.tokenPayload || {}) as Record<string, unknown>;
    const installationId = Number(payload.installationId || conn.teamId);
    if (!Number.isInteger(installationId) || installationId <= 0) return null;

    return {
      installationId,
      accountLogin: String(payload.accountLogin || 'GitHub'),
      accountType: String(payload.accountType || 'User'),
      repositorySelection: String(payload.repositorySelection || 'selected'),
      manageUrl:
        typeof payload.manageUrl === 'string' && payload.manageUrl.startsWith('https://github.com/')
          ? payload.manageUrl
          : `https://github.com/settings/installations/${installationId}`,
    };
  }

  /**
   * Resolves the best GitHub access token for a tenant:
   * 1. Short-lived GitHub App installation token (Option B — granular per-repo permissions)
   * 2. Clerk GitHub OAuth token (Option A — automatic fallback)
   */
  async resolveTokenForTenant(
    tenantId: string,
  ): Promise<{ token: string | null; mode: 'github_app' | 'oauth' | 'none' }> {
    if (this.isConfigured()) {
      const installation = await this.getTenantInstallation(tenantId);
      if (installation) {
        const appToken = await this.mintInstallationToken(installation.installationId);
        if (appToken) {
          return { token: appToken, mode: 'github_app' };
        }
      }
    }

    const oauthToken = await getGithubToken(tenantId);
    if (oauthToken) {
      return { token: oauthToken, mode: 'oauth' };
    }

    return { token: null, mode: 'none' };
  }

  /**
   * Generates a CSRF-protected GitHub App installation URL for the tenant.
   */
  async createInstallUrl(tenantId: string): Promise<{ url: string }> {
    const cfg = this.getConfig();
    if (!cfg) {
      throw new BadRequestException(
        'GitHub App is not configured yet. Configure GITHUB_APP_ID, GITHUB_APP_SLUG, and GITHUB_APP_PRIVATE_KEY on the API.',
      );
    }

    const rawState = crypto.randomBytes(24).toString('base64url');
    const stateHash = hashState(rawState);
    const expiresAt = new Date(Date.now() + STATE_TTL_MS);

    await this.prisma.externalProviderOAuthState.create({
      data: {
        tenantId,
        provider: GITHUB_APP_PROVIDER,
        stateHash,
        codeVerifierPayload: { createdAt: new Date().toISOString() },
        expiresAt,
      },
    });

    const url = `https://github.com/apps/${encodeURIComponent(cfg.slug)}/installations/new?state=${encodeURIComponent(rawState)}`;
    return { url };
  }

  /**
   * Completes the GitHub App installation callback after validating the CSRF state
   * and verifying the installation with GitHub's App API.
   */
  async completeInstallation(
    tenantId: string,
    installationIdRaw: string,
    rawState: string,
  ): Promise<GithubAppInstallationInfo> {
    if (!this.isConfigured()) {
      throw new BadRequestException('GitHub App is not configured on this AetherHost instance.');
    }

    const installationId = Number(installationIdRaw);
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new BadRequestException('Invalid GitHub installation ID.');
    }

    const stateHash = hashState(rawState);
    const stateRecord = await this.prisma.externalProviderOAuthState.findUnique({
      where: { stateHash },
    });

    if (
      !stateRecord ||
      stateRecord.tenantId !== tenantId ||
      stateRecord.provider !== GITHUB_APP_PROVIDER ||
      stateRecord.expiresAt.getTime() < Date.now()
    ) {
      throw new BadRequestException(
        'GitHub App installation state is invalid or expired. Please start the installation again.',
      );
    }

    // Consume state token atomically so it cannot be replayed.
    await this.prisma.externalProviderOAuthState.delete({
      where: { id: stateRecord.id },
    });

    // Verify the installation exists via GitHub App JWT.
    const appJwt = this.createAppJwt();
    const res = await fetch(`https://api.github.com/app/installations/${installationId}`, {
      headers: {
        Authorization: `Bearer ${appJwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AetherHost-API',
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      throw new BadRequestException(
        `GitHub could not verify installation #${installationId} (HTTP ${res.status}).`,
      );
    }

    const data = (await res.json()) as {
      id?: number;
      account?: { login?: string; type?: string };
      repository_selection?: string;
      html_url?: string;
    };

    const info: GithubAppInstallationInfo = {
      installationId,
      accountLogin: data.account?.login || 'GitHub',
      accountType: data.account?.type || 'User',
      repositorySelection: data.repository_selection || 'selected',
      manageUrl:
        data.html_url || `https://github.com/settings/installations/${installationId}`,
    };

    await this.prisma.externalProviderConnection.upsert({
      where: {
        tenantId_provider: {
          tenantId,
          provider: GITHUB_APP_PROVIDER,
        },
      },
      create: {
        tenantId,
        provider: GITHUB_APP_PROVIDER,
        teamId: String(installationId),
        status: 'connected',
        tokenPayload: info as unknown as Record<string, string | number>,
        grantedScopes: ['contents:read', 'metadata:read', 'webhooks'],
      },
      update: {
        teamId: String(installationId),
        status: 'connected',
        tokenPayload: info as unknown as Record<string, string | number>,
        grantedScopes: ['contents:read', 'metadata:read', 'webhooks'],
      },
    });

    this.tokenCache.delete(installationId);
    return info;
  }

  async disconnectInstallation(tenantId: string): Promise<{ disconnected: true }> {
    const existing = await this.getTenantInstallation(tenantId);
    if (existing) {
      this.tokenCache.delete(existing.installationId);
    }
    await this.prisma.externalProviderConnection.deleteMany({
      where: {
        tenantId,
        provider: GITHUB_APP_PROVIDER,
      },
    });
    return { disconnected: true };
  }

  async listInstallationRepositories(
    installationId: number,
    query?: string,
  ): Promise<{ repos: GithubRepositoryItem[]; error?: string }> {
    const token = await this.mintInstallationToken(installationId);
    if (!token) {
      return {
        repos: [],
        error: 'Could not mint a GitHub App installation token. Reconfigure or reinstall the GitHub App.',
      };
    }

    try {
      const res = await fetch(
        'https://api.github.com/installation/repositories?per_page=100',
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'AetherHost-API',
          },
          signal: AbortSignal.timeout(12_000),
        },
      );

      if (!res.ok) {
        return {
          repos: [],
          error: `GitHub App installation returned HTTP ${res.status} while listing repositories.`,
        };
      }

      const body = (await res.json()) as { repositories?: Array<Record<string, unknown>> };
      const repos = (body.repositories || [])
        .map((r) => normalizeGithubRepository(r))
        .filter((item): item is GithubRepositoryItem => item !== null)
        .sort((a, b) => {
          const timeA = a.pushedAt ? Date.parse(a.pushedAt) : 0;
          const timeB = b.pushedAt ? Date.parse(b.pushedAt) : 0;
          return timeB - timeA;
        });

      return { repos: filterGithubRepositories(repos, query) };
    } catch (err) {
      this.logger.warn(
        `Failed to list GitHub App installation repositories: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        repos: [],
        error: 'Could not reach GitHub to load installation repositories.',
      };
    }
  }

  /**
   * Lists accessible repositories for the tenant using Option B (GitHub App) if installed,
   * seamlessly falling back to Option A (Clerk GitHub OAuth).
   */
  async listRepositoriesForTenant(
    tenantId: string,
    query?: string,
  ): Promise<GithubRepositoriesResponse> {
    const githubAppConfigured = this.isConfigured();

    if (githubAppConfigured) {
      const installation = await this.getTenantInstallation(tenantId);
      if (installation) {
        const result = await this.listInstallationRepositories(installation.installationId, query);
        return {
          connected: true,
          mode: 'github_app',
          githubAppConfigured,
          installation,
          repos: result.repos,
          ...(result.error ? { error: result.error } : {}),
        };
      }
    }

    const oauthToken = await getGithubToken(tenantId);
    if (oauthToken) {
      const result = await listGithubOAuthRepositories(oauthToken, query);
      return {
        connected: true,
        mode: 'oauth',
        githubAppConfigured,
        installation: null,
        repos: result.repos,
        ...(result.error ? { error: result.error } : {}),
      };
    }

    return {
      connected: false,
      mode: 'none',
      githubAppConfigured,
      installation: null,
      repos: [],
    };
  }
}
