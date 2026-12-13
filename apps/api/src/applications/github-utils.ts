import { Logger } from '@nestjs/common';
import { clerkClient } from '@clerk/clerk-sdk-node';

const logger = new Logger('GitHubUtils');

export async function getGithubToken(tenantId: string): Promise<string | null> {
  try {
    const tokens = await clerkClient.users.getUserOauthAccessToken(tenantId, 'oauth_github');
    if (tokens?.data && tokens.data.length > 0) {
      return tokens.data[0].token;
    }
  } catch (err) {
    logger.warn(
      `Failed to get github token for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

export function parseGithubOwnerRepo(urlOrName?: string | null): { owner: string; repo: string } | null {
  if (!urlOrName) return null;
  const cleaned = urlOrName.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const match = cleaned.match(/(?:github\.com[:/]|git@github\.com:)?([^/\s]+)\/([^/\s]+)$/i);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

export function normalizeRepoFullName(urlOrName?: string | null): string | null {
  const parsed = parseGithubOwnerRepo(urlOrName);
  if (!parsed) return null;
  return `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`;
}

/**
 * Extracts a Git commit SHA prefix (7-40 hex characters) from either a full SHA,
 * a short SHA, or a formatted commit message ("e6675a9: feat: ...").
 */
export function extractCommitRevisionPrefix(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('aetherhost-ai-pending:')) return null;
  const match = trimmed.match(/^([0-9a-f]{7,40})(?:\b|:|$)/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Compares two Git revision strings (short or full 40-char SHAs) for equivalence.
 */
export function isSameGitRevision(
  revA?: string | null,
  revB?: string | null,
): boolean {
  const shaA = extractCommitRevisionPrefix(revA);
  const shaB = extractCommitRevisionPrefix(revB);
  if (!shaA || !shaB) return false;
  return shaA.startsWith(shaB) || shaB.startsWith(shaA);
}

/**
 * An immutable digest or release/commit tag cannot change when Docker pulls it
 * again. Only well-known floating tags are safe to redeploy on a source push.
 */
export function isFloatingContainerImage(image?: string | null): boolean {
  const reference = image?.trim().toLowerCase();
  if (!reference || reference.includes('@sha256:')) return false;
  const lastSlash = reference.lastIndexOf('/');
  const tagSeparator = reference.lastIndexOf(':');
  if (tagSeparator <= lastSlash) return true; // Docker defaults this to latest.
  const tag = reference.slice(tagSeparator + 1);
  return ['latest', 'edge', 'main', 'master', 'dev', 'canary'].includes(tag);
}

export async function ensureGithubWebhook(
  tenantId: string,
  githubRepoUrl: string,
): Promise<boolean> {
  const parsed = parseGithubOwnerRepo(githubRepoUrl);
  if (!parsed) return false;

  const token = await getGithubToken(tenantId);
  if (!token) return false;

  const baseDomain = process.env.BASE_DOMAIN || 'aetherhost.app';
  const webhookUrl =
    process.env.GITHUB_WEBHOOK_URL ||
    (process.env.API_BASE_URL
      ? `${process.env.API_BASE_URL}/v1/webhooks/github`
      : `https://api.${baseDomain}/v1/webhooks/github`);

  const secret = process.env.GITHUB_WEBHOOK_SECRET;

  try {
    // 1. Check existing webhooks on repository
    const listRes = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/hooks`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'AetherHost-API',
        },
      },
    );

    if (listRes.status === 200) {
      const hooks = (await listRes.json()) as Array<{ config?: { url?: string } }>;
      const alreadyInstalled = hooks.some(
        (h) => h.config?.url?.toLowerCase() === webhookUrl.toLowerCase(),
      );
      if (alreadyInstalled) {
        logger.debug(
          `GitHub webhook already registered on ${parsed.owner}/${parsed.repo}`,
        );
        return true;
      }
    }

    // 2. Register webhook
    const createRes = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/hooks`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'AetherHost-API',
        },
        body: JSON.stringify({
          name: 'web',
          active: true,
          events: ['push'],
          config: {
            url: webhookUrl,
            content_type: 'json',
            ...(secret ? { secret } : {}),
            insecure_ssl: '0',
          },
        }),
      },
    );

    if (createRes.status === 201) {
      logger.log(
        `Successfully registered GitHub push webhook on ${parsed.owner}/${parsed.repo} -> ${webhookUrl}`,
      );
      return true;
    } else if (createRes.status === 422) {
      logger.debug(
        `Webhook hook configuration already exists on ${parsed.owner}/${parsed.repo}`,
      );
      return true;
    } else {
      const errText = await createRes.text();
      logger.warn(
        `GitHub webhook creation returned ${createRes.status} for ${parsed.owner}/${parsed.repo}: ${errText}`,
      );
      return false;
    }
  } catch (err) {
    logger.warn(
      `Failed to ensure GitHub webhook for ${parsed.owner}/${parsed.repo}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

export async function fetchLatestCommitSha(
  githubRepoUrl: string,
  token?: string | null,
): Promise<{ sha: string; message: string; author: string } | null> {
  const parsed = parseGithubOwnerRepo(githubRepoUrl);
  if (!parsed) return null;

  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AetherHost-API',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits?per_page=1`,
      { headers },
    );
    if (!res.ok) return null;
    const commits = (await res.json()) as Array<{
      sha: string;
      commit?: { message?: string; author?: { name?: string } };
    }>;
    if (!Array.isArray(commits) || commits.length === 0) return null;

    const latest = commits[0];
    return {
      sha: latest.sha,
      message: latest.commit?.message?.split('\n')[0] || '',
      author: latest.commit?.author?.name || 'Unknown',
    };
  } catch (err) {
    logger.debug(
      `Failed to fetch latest commit for ${githubRepoUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

const REPOSITORY_SOURCE_FILE = /(^|\/)(?:Dockerfile(?:\.[^/]+)?|docker-compose(?:\.[^/]+)?\.ya?ml|compose\.ya?ml|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|tsconfig(?:\.[^/]+)?\.json|next\.config\.[^/]+|vite\.config\.[^/]+|turbo\.json|README\.md|(?:deployment|infra|scripts|src|app|pages|public|server|api|lib|apps|packages|services)\/.*\.(?:[cm]?[jt]sx?|py|go|rs|java|php|rb|css|scss|html|json|ya?ml|toml|env(?:\.example)?))$/i;
const EXCLUDED_REPOSITORY_PATH = /(^|\/)(?:node_modules|\.git|dist|build|coverage|vendor|\.next)\//i;
const MAX_SOURCE_FILES = 60;
const MAX_SOURCE_BYTES = 240_000;

function sourcePriority(path: string) {
  if (/^(Dockerfile|docker-compose(?:\.[^/]+)?\.ya?ml|compose\.ya?ml|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|turbo\.json)$/i.test(path)) return 0;
  if (/^(deployment|infra|scripts)\//i.test(path)) return 1;
  if (/^(apps|packages|services)\/[^/]+\/package\.json$/i.test(path)) return 2;
  return 3;
}

/**
 * Reads a bounded, text-only view of a connected repository for AI edits.
 * The OAuth token stays server-side; source is never sent to the browser.
 */
export async function fetchGithubRepositoryFiles(
  githubRepoUrl: string,
  token?: string | null,
): Promise<{ path: string; content: string }[]> {
  const parsed = parseGithubOwnerRepo(githubRepoUrl);
  if (!parsed) return [];

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AetherHost-API',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const repoResponse = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}`,
      { headers },
    );
    if (!repoResponse.ok) return [];
    const repository = (await repoResponse.json()) as { default_branch?: string };
    const branch = repository.default_branch || 'main';

    const treeResponse = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      { headers },
    );
    if (!treeResponse.ok) return [];
    const tree = (await treeResponse.json()) as {
      tree?: Array<{ path?: string; type?: string; sha?: string; size?: number }>;
    };

    const candidates = (tree.tree || [])
      .filter((entry) =>
        entry.type === 'blob' &&
        !!entry.path &&
        !!entry.sha &&
        !EXCLUDED_REPOSITORY_PATH.test(entry.path) &&
        REPOSITORY_SOURCE_FILE.test(entry.path),
      )
      .sort((a, b) =>
        sourcePriority(a.path || '') - sourcePriority(b.path || '') ||
        (a.path || '').localeCompare(b.path || ''),
      )
      .slice(0, MAX_SOURCE_FILES);

    const files: { path: string; content: string }[] = [];
    let totalBytes = 0;
    for (const entry of candidates) {
      if (!entry.path || !entry.sha || (entry.size || 0) > 80_000) continue;
      if (totalBytes + (entry.size || 0) > MAX_SOURCE_BYTES) continue;
      const blobResponse = await fetch(
        `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/blobs/${entry.sha}`,
        { headers },
      );
      if (!blobResponse.ok) continue;
      const blob = (await blobResponse.json()) as { content?: string; encoding?: string };
      if (!blob.content || blob.encoding !== 'base64') continue;
      const content = Buffer.from(blob.content.replace(/\n/g, ''), 'base64').toString('utf8');
      if (content.includes('\u0000')) continue;
      totalBytes += Buffer.byteLength(content, 'utf8');
      files.push({ path: entry.path, content });
    }
    return files;
  } catch (err) {
    logger.warn(
      `Failed to read source from ${githubRepoUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export interface GithubRepositoryItem {
  id: number;
  name: string;
  fullName: string;
  owner: {
    login: string;
    avatarUrl: string;
  };
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  cloneUrl: string;
  description: string | null;
  language: string | null;
  pushedAt: string | null;
}

interface RawGithubRepository {
  id?: number;
  name?: string;
  full_name?: string;
  owner?: { login?: string; avatar_url?: string };
  private?: boolean;
  default_branch?: string;
  html_url?: string;
  clone_url?: string;
  description?: string | null;
  language?: string | null;
  pushed_at?: string | null;
}

export function normalizeGithubRepository(raw: RawGithubRepository): GithubRepositoryItem | null {
  if (!raw?.id || !raw?.name || !raw?.full_name || !raw?.html_url) {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name,
    fullName: raw.full_name,
    owner: {
      login: raw.owner?.login || raw.full_name.split('/')[0] || '',
      avatarUrl: raw.owner?.avatar_url || '',
    },
    private: Boolean(raw.private),
    defaultBranch: raw.default_branch || 'main',
    htmlUrl: raw.html_url,
    cloneUrl: raw.clone_url || `${raw.html_url}.git`,
    description: raw.description ?? null,
    language: raw.language ?? null,
    pushedAt: raw.pushed_at ?? null,
  };
}

export function filterGithubRepositories(
  repos: GithubRepositoryItem[],
  query?: string,
): GithubRepositoryItem[] {
  const q = query?.trim().toLowerCase();
  if (!q) return repos;
  return repos.filter(
    (repo) =>
      repo.fullName.toLowerCase().includes(q) ||
      repo.name.toLowerCase().includes(q) ||
      (repo.description?.toLowerCase().includes(q) ?? false) ||
      (repo.language?.toLowerCase().includes(q) ?? false),
  );
}

export async function listGithubOAuthRepositories(
  token: string,
  query?: string,
): Promise<{ repos: GithubRepositoryItem[]; error?: string }> {
  try {
    const res = await fetch(
      'https://api.github.com/user/repos?sort=pushed&direction=desc&per_page=100&affiliation=owner,collaborator,organization_member',
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'AetherHost-API',
        },
        signal: AbortSignal.timeout(12_000),
      },
    );

    if (res.status === 401 || res.status === 403) {
      return {
        repos: [],
        error: 'GitHub OAuth token lacks repository permissions or has expired. Reconnect GitHub to refresh access.',
      };
    }
    if (!res.ok) {
      return {
        repos: [],
        error: `GitHub API returned HTTP ${res.status} while listing repositories.`,
      };
    }

    const rawList = (await res.json()) as RawGithubRepository[];
    if (!Array.isArray(rawList)) {
      return { repos: [] };
    }

    const repos = rawList
      .map(normalizeGithubRepository)
      .filter((item): item is GithubRepositoryItem => item !== null);

    return { repos: filterGithubRepositories(repos, query) };
  } catch (err) {
    logger.warn(
      `Failed to list OAuth repositories: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      repos: [],
      error: 'Could not reach GitHub to load your repositories.',
    };
  }
}
