'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useUser } from '@clerk/nextjs'
import {
  Check,
  ExternalLink,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Unlink,
} from 'lucide-react'
import {
  createGithubAppInstallUrl,
  disconnectGithubApp,
  listGithubRepositories,
  type GithubRepositoriesResponse,
  type GithubRepositoryItem,
} from '../app/actions'

function formatRelativeTime(iso: string | null): string {
  if (!iso) return ''
  const diffMs = Date.now() - Date.parse(iso)
  if (!Number.isFinite(diffMs) || diffMs < 0) return ''
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 60) return `${Math.max(1, mins)}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  return `${months}mo ago`
}

interface GithubRepoPickerProps {
  selectedRepoUrl: string
  inspecting: boolean
  onSelectRepo: (repo: GithubRepositoryItem) => void
  onManualUrlChange: (url: string) => void
  onInspectManualUrl: () => void
}

export default function GithubRepoPicker({
  selectedRepoUrl,
  inspecting,
  onSelectRepo,
  onManualUrlChange,
  onInspectManualUrl,
}: GithubRepoPickerProps) {
  const { user } = useUser()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<GithubRepositoriesResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [ownerFilter, setOwnerFilter] = useState<string>('all')
  const [showManual, setShowManual] = useState(false)
  const [connecting, setConnecting] = useState<'oauth' | 'app' | 'disconnect' | null>(null)

  const loadRepos = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await listGithubRepositories()
    setLoading(false)
    if (res.error) {
      setError(res.error)
      return
    }
    setData(res.data || null)
    if (res.data?.error) {
      setError(res.data.error)
    }
  }, [])

  useEffect(() => {
    void loadRepos()
  }, [loadRepos])

  const owners = useMemo(() => {
    const set = new Set<string>()
    for (const repo of data?.repos || []) {
      if (repo.owner?.login) set.add(repo.owner.login)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [data?.repos])

  const filteredRepos = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (data?.repos || []).filter((repo) => {
      if (ownerFilter !== 'all' && repo.owner.login !== ownerFilter) return false
      if (!q) return true
      return (
        repo.fullName.toLowerCase().includes(q) ||
        repo.name.toLowerCase().includes(q) ||
        (repo.description?.toLowerCase().includes(q) ?? false) ||
        (repo.language?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [data?.repos, ownerFilter, search])

  async function handleConnectClerkGithub() {
    if (!user) return
    setConnecting('oauth')
    setError(null)
    try {
      const externalAccount = await user.createExternalAccount({
        strategy: 'oauth_github',
        redirectUrl: `${window.location.origin}/console`,
        additionalScopes: ['repo', 'read:org'],
      })
      const redirectUrl = externalAccount?.verification?.externalVerificationRedirectURL
      if (redirectUrl) {
        window.location.href = redirectUrl.toString()
        return
      }
      await loadRepos()
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not start GitHub OAuth connection. You can still paste a repository URL below.',
      )
    } finally {
      setConnecting(null)
    }
  }

  async function handleInstallGithubApp() {
    setConnecting('app')
    setError(null)
    const res = await createGithubAppInstallUrl()
    setConnecting(null)
    if (res.error || !res.url) {
      setError(res.error || 'Could not generate GitHub App installation URL.')
      return
    }
    window.location.href = res.url
  }

  async function handleDisconnectGithubApp() {
    setConnecting('disconnect')
    setError(null)
    const res = await disconnectGithubApp()
    setConnecting(null)
    if (res.error) {
      setError(res.error)
      return
    }
    await loadRepos()
  }

  return (
    <div className="space-y-3">
      {/* Header bar: connection status + mode actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">Import Git Repository</span>
          {data?.mode === 'github_app' && data.installation && (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
              <ShieldCheck className="h-3 w-3" />
              GitHub App · {data.installation.accountLogin}
            </span>
          )}
          {data?.mode === 'oauth' && (
            <span className="inline-flex items-center gap-1 rounded-full border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-400">
              <GitBranch className="h-3 w-3" />
              GitHub OAuth
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {data?.mode === 'github_app' && data.installation && (
            <>
              <a
                href={data.installation.manageUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                Configure repos
                <ExternalLink className="h-3 w-3" />
              </a>
              <button
                type="button"
                onClick={handleDisconnectGithubApp}
                disabled={connecting === 'disconnect'}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-red-400 disabled:opacity-50"
                title="Disconnect GitHub App"
              >
                <Unlink className="h-3 w-3" />
              </button>
            </>
          )}
          {data?.mode === 'oauth' && data.githubAppConfigured && (
            <button
              type="button"
              onClick={handleInstallGithubApp}
              disabled={connecting === 'app'}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {connecting === 'app' ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3 text-emerald-400" />}
              Use GitHub App
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadRepos()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            aria-label="Refresh repositories"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Loading state */}
      {loading && !data && (
        <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-background/60 py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading your GitHub repositories...
        </div>
      )}

      {/* Not connected state */}
      {!loading && data && !data.connected && (
        <div className="rounded-md border border-dashed border-border bg-background/60 p-4 text-center">
          <p className="text-xs font-medium text-foreground">Connect GitHub to browse &amp; import repositories</p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Search your personal or organization repositories and import with one click.
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {data.githubAppConfigured && (
              <button
                type="button"
                onClick={handleInstallGithubApp}
                disabled={connecting !== null}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {connecting === 'app' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                Install GitHub App (select repos)
              </button>
            )}
            <button
              type="button"
              onClick={handleConnectClerkGithub}
              disabled={connecting !== null}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {connecting === 'oauth' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitBranch className="h-3.5 w-3.5" />}
              Connect GitHub Account
            </button>
          </div>
        </div>
      )}

      {/* Connected repository picker */}
      {data?.connected && (
        <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            {owners.length > 1 && (
              <select
                value={ownerFilter}
                onChange={(e) => setOwnerFilter(e.target.value)}
                aria-label="Filter by GitHub account"
                className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
              >
                <option value="all">All accounts ({data.repos.length})</option>
                {owners.map((owner) => (
                  <option key={owner} value={owner}>
                    {owner}
                  </option>
                ))}
              </select>
            )}
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search repositories..."
                className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-3 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
              />
            </div>
          </div>

          <div className="max-h-52 divide-y divide-border overflow-y-auto rounded-md border border-border bg-background">
            {filteredRepos.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                {data.repos.length === 0
                  ? 'No repositories available for this connection.'
                  : `No repositories match "${search}".`}
              </div>
            ) : (
              filteredRepos.map((repo) => {
                const isSelected =
                  selectedRepoUrl.trim().replace(/\.git$/, '').toLowerCase() ===
                  repo.htmlUrl.toLowerCase()
                return (
                  <div
                    key={repo.id}
                    className={`flex items-center justify-between gap-3 px-3 py-2.5 transition-colors ${
                      isSelected ? 'bg-primary/10' : 'hover:bg-muted/40'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {repo.private ? (
                          <Lock className="h-3 w-3 shrink-0 text-amber-400" />
                        ) : (
                          <Globe className="h-3 w-3 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate text-xs font-medium text-foreground">
                          {repo.fullName}
                        </span>
                        {repo.language && (
                          <span className="hidden rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
                            {repo.language}
                          </span>
                        )}
                        {repo.pushedAt && (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {formatRelativeTime(repo.pushedAt)}
                          </span>
                        )}
                      </div>
                      {repo.description && (
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {repo.description}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={inspecting}
                      onClick={() => onSelectRepo(repo)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                        isSelected
                          ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
                          : 'bg-primary text-primary-foreground hover:bg-primary/90'
                      }`}
                    >
                      {isSelected && inspecting ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : isSelected ? (
                        <Check className="h-3 w-3" />
                      ) : null}
                      {isSelected ? 'Selected' : 'Import'}
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}

      {error && (
        <p className="rounded-md border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
          {error}
        </p>
      )}

      {/* Manual URL fallback */}
      <div className="pt-1">
        <button
          type="button"
          onClick={() => setShowManual((prev) => !prev)}
          className="text-[11px] font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {showManual ? 'Hide manual repository URL' : 'Or paste a GitHub repository URL manually'}
        </button>

        {(showManual || (!data?.connected && !loading)) && (
          <div className="mt-2 flex items-end gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <label htmlFor="githubRepo" className="text-xs font-medium text-foreground">
                GitHub repository URL
              </label>
              <input
                id="githubRepo"
                name="githubRepo"
                type="url"
                required
                value={selectedRepoUrl}
                onChange={(event) => onManualUrlChange(event.target.value)}
                placeholder="https://github.com/owner/repository"
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
              />
            </div>
            <button
              type="button"
              onClick={onInspectManualUrl}
              disabled={inspecting || !selectedRepoUrl.trim()}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              {inspecting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <GitBranch className="h-3.5 w-3.5" />
              )}
              {inspecting ? 'Inspecting' : 'Inspect'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
