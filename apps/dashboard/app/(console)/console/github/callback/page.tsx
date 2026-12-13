import Link from 'next/link'
import { redirect } from 'next/navigation'
import { completeGithubAppInstall } from '../../../../actions'

export const dynamic = 'force-dynamic'

export default async function GithubAppCallbackPage({
  searchParams,
}: {
  searchParams: Promise<{ installation_id?: string; state?: string; setup_action?: string }>
}) {
  const params = await searchParams
  const installationId = params.installation_id?.trim() || ''
  const state = params.state?.trim() || ''

  if (!installationId || !state) {
    return (
      <div className="mx-auto max-w-md py-16">
        <div className="rounded-lg border border-border bg-card p-6 text-center">
          <h1 className="text-base font-semibold text-foreground">Incomplete GitHub App callback</h1>
          <p className="mt-2 text-xs text-muted-foreground">
            Missing GitHub installation parameters. Please start the installation again from the AetherHost Console.
          </p>
          <Link
            href="/console"
            className="mt-4 inline-flex items-center rounded-md bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            Return to Console
          </Link>
        </div>
      </div>
    )
  }

  const result = await completeGithubAppInstall(installationId, state)
  if (result.error) {
    return (
      <div className="mx-auto max-w-md py-16">
        <div className="rounded-lg border border-red-500/20 bg-card p-6 text-center">
          <h1 className="text-base font-semibold text-foreground">GitHub App connection failed</h1>
          <p className="mt-2 text-xs text-red-400">{result.error}</p>
          <Link
            href="/console"
            className="mt-4 inline-flex items-center rounded-md bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            Return to Console
          </Link>
        </div>
      </div>
    )
  }

  redirect('/console?github_app=connected')
}
