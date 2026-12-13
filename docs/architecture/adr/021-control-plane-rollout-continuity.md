# ADR 021: Standby-backed control-plane releases

Status: proposed; not deployed until the isolated continuity test and release
checks pass and the initial transition is explicitly reviewed.

The control plane previously recreated its sole API and dashboard containers
before checking readiness, which can temporarily remove the Traefik routes.
During a normal application release, this design starts healthy temporary API
and dashboard containers on the same routes before replacing either primary.
The dashboard uses the standby API while the primary API is replaced. Standbys
are removed only after both primaries are healthy. Traefik and its read-only
Docker proxy are not restarted during this application rollout.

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
Traefik instance while replacing synthetic services. A separate failure test
checks ordering and preservation of standbys. Neither test alone proves zero
production downtime. Before enabling on the VPS, test the initial transition,
real Docker-provider health behavior, rollback and frontend asset compatibility
in an isolated replica, and plan a recovery window. In particular, changing
the deployment entrypoint can affect the release that installs the change.
