# ADR 021: Standby-backed control-plane releases

Status: proposed; not deployed until the isolated continuity test and release
checks pass and the initial transition is explicitly reviewed.

The control plane previously recreated its sole API and dashboard containers
before checking readiness, which can temporarily remove the Traefik routes.
During a normal application release, this design starts healthy temporary API
and dashboard containers behind separate higher-priority routers before
replacing either primary. The standby dashboard uses the standby API while the
primary API is replaced. Once the primaries are healthy, standby healthchecks
are deliberately failed to allow routing to return to the primaries before the
standbys stop. Each cutover is gated by two consecutive origin requests with
the expected standby routing marker, or without it when returning to the
primary. If the primary route cannot be verified, the standby is re-enabled
and left for operator recovery. Traefik and its read-only
Docker proxy are not restarted during this application rollout.
The standby API runs in traffic-only mode: scheduled Nest jobs and the billing
queue processor are not registered, avoiding duplicate polling and background
work while the primary is active. The standby can still enqueue webhooks for
the primary processor. This protection covers the application's current
scheduled jobs and billing processor; new background workers must be designed
and tested to respect the same role before release.
Before migrations or replacement, the rollout compares the running edge
services' Compose configuration hashes with the requested configuration. If
they differ, it refuses the normal rollout rather than silently skipping edge
changes or restarting the shared router.

On failure, temporary standbys are deliberately left in place. A subsequent
rollout fails closed if they exist; an operator must inspect all four services
and routes, restore primary health and normal dashboard API configuration,
then remove only the confirmed temporary services. Do not use a broad Compose
`down` against the production project. Database migration execution precedes
the rollout, so each migration must remain compatible with both old and new
versions. This procedure does not protect against incompatible migrations,
single-server failure, Docker or edge-proxy failure, DNS/TLS incidents, or
cached browser pages requesting assets from an older Next.js build.

The simulated CI test sends repeated real HTTP requests through an isolated
Traefik instance while replacing synthetic services, including a separate
customer application. It uses test-specific hostnames and router labels, not
the production TLS configuration. A separate failure test
checks ordering and preservation of standbys. Neither test alone proves zero
production downtime. Before enabling on the VPS, test the initial transition,
real Docker-provider health behavior, rollback and frontend asset compatibility
in an isolated replica, and plan a recovery window. In particular, changing
the deployment entrypoint can affect the release that installs the change: the
already-running old entrypoint may perform the original in-place replacement.
The first production rollout must not rely on merging this change alone. A
fresh GitHub-hosted-runner-only bootstrap test constructs a disposable git
remote and production-like paths, stages the candidate entrypoint in the
existing root-owned bootstrap mechanism, and confirms the staged rollout—not
the old in-place Compose command—is called. Docker and image verification are
mocked in this bootstrap test; the separate traffic simulation uses real Docker
and Traefik. Neither substitutes for a reviewed production transition,
compatible database migrations, and a recovery plan.
