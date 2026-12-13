# ADR 020: Conservative Dockerfile-free GitHub npm builds

Status: implemented in the Go agent; deployment and end-to-end validation are
required before claiming production availability.

GitHub blue-green deployments previously required a repository Dockerfile.
For a repository without one, the agent may generate a temporary build recipe
only for a root-level, single-package npm project with a regular package.json,
package-lock.json and an explicit start script. Existing Dockerfiles are always
authoritative. Workspaces, alternate package managers, and ambiguous projects
fail with an instruction to provide a Dockerfile; the agent does not invent a
placeholder application or push generated files to the repository.

The generated recipe installs the locked dependencies in a Node 22 image and
runs any declared build script at container startup before the start script.
This allows the build to see application environment values, including public
Next.js configuration, without placing those values into the Docker image.
It also means slower restarts, potentially substantial memory and CPU use,
and build output in runtime logs. Source-controlled lifecycle scripts execute
with application environment access; projects and dependencies must be trusted.
Do not print secrets in build scripts. Private npm registry credentials and
native build tools are not automatically supported.

The repository's ignore rules are preserved and mandatory environment, npm
credential, Git and generated-file exclusions are appended. The temporary
recipe is removed after the deployment attempt. A prior live slot is retained
on fallback, build or readiness failure. The output is still a Docker container;
this feature removes the requirement for a user-authored Dockerfile, not the
platform's dependency on Docker. Build-time resource limits, explicit build
configuration, other runtimes and monorepos remain future work.
