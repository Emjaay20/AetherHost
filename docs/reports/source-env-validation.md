# Source deployment environment validation

A Node.js source deployment with a port or health-check path could fail when
the user chose **Save & Redeploy** for environment variables. The validator
incorrectly treated those routing settings as requiring a prebuilt image,
even though the source runtime supports them. No Dockerfile or image is needed
merely to set the port or health path of this Node.js source deployment.

The updated validator accepts those settings for Node source applications while
continuing to validate their ranges and reject managed database or worker
contracts without an image. Image-backed workloads retain their reserved
environment-key restrictions, including on save-only operations.

Save-and-redeploy now runs redeploy preflight before saving the environment,
avoiding a partially applied secret update when the preflight rejects it. This
does not guarantee atomicity for failures after the database update or event
publication; those remain separate reliability work. This fix does not add
support for arbitrary repositories, change runtime versions, or rotate any
credentials. For leaked database credentials, coordinate a safe replacement,
update all consumers, verify access, and revoke old credentials.

The HTTP integration test uses a disposable in-memory application, a synthetic
tenant and non-secret values. It exercises the real controller and service,
but does not authenticate with Clerk, create a container, or touch production
data. The separate isolated HTTP/Traefik rollout simulation is tracked in
PR #105.
