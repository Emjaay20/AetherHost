package main

import (
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const maxConcurrentProvisioning = 2

// The scheduler is deliberately process-local. The control plane remains the
// durable source of truth: an application left in "provisioning" after an
// agent restart is picked up by the next agent process. Locally, this prevents
// each five-second poll from starting the same deployment more than once.
var provisioningScheduler = struct {
	sync.Mutex
	inFlight  map[string]struct{}
	semaphore chan struct{}
}{
	inFlight:  make(map[string]struct{}),
	semaphore: make(chan struct{}, maxConcurrentProvisioning),
}

// bindWorkloadConfigFiles replaces Compose-relative config mounts with the
// host-visible deployment path. The agent runs in a container, so paths such
// as /app/deployments/... exist only inside the agent. Docker, however, reads
// bind-mount sources on the VPS host. Named data volumes remain unchanged.
func bindWorkloadConfigFiles(compose, projectsRoot, deploymentName string, configFiles map[string]string) (string, error) {
	if !filepath.IsAbs(projectsRoot) {
		return "", fmt.Errorf("projects root must be an absolute host path")
	}
	if safeAppName(deploymentName) != deploymentName {
		return "", fmt.Errorf("invalid workload deployment name")
	}

	hostAppDir := filepath.Join(projectsRoot, deploymentName)
	for path := range configFiles {
		if filepath.Base(path) != path || path == "." {
			return "", fmt.Errorf("workload config path rejected: %s", path)
		}
		compose = strings.ReplaceAll(compose, "./"+path+":", filepath.Join(hostAppDir, path)+":")
	}
	return compose, nil
}

func provisionPendingApps(controlPlaneURL, controlPlaneRoot, projectsRoot, baseDomain string) {
	pendingApps, err := fetchApplicationsByStatus(controlPlaneURL, "pending")
	if err != nil {
		logger.Warn("failed to poll pending applications", slog.String("error", err.Error()))
		return
	}
	// A process restart can leave an application marked provisioning. Pick it up
	// again on the next poll rather than leaving the dashboard stuck forever.
	provisioningApps, err := fetchApplicationsByStatus(controlPlaneURL, "provisioning")
	if err != nil {
		logger.Warn("failed to poll provisioning applications", slog.String("error", err.Error()))
	}

	apps := append(pendingApps, provisioningApps...)
	seen := make(map[string]bool, len(apps))

	for _, app := range apps {
		if app.ID == "" || seen[app.ID] {
			continue
		}
		seen[app.ID] = true
		scheduleProvisioning(app, controlPlaneURL, controlPlaneRoot, projectsRoot, baseDomain)
	}
}

// scheduleProvisioning never waits for another application's health check.
// The previous queue waited for every active job before polling again, so a
// slow or invalid deployment could leave a newly queued app appearing pending
// for several minutes. Capacity is bounded, while new work is discovered on
// the next five-second poll as soon as a slot becomes free.
func scheduleProvisioning(app Application, controlPlaneURL, controlPlaneRoot, projectsRoot, baseDomain string) {
	provisioningScheduler.Lock()
	if _, alreadyRunning := provisioningScheduler.inFlight[app.ID]; alreadyRunning {
		provisioningScheduler.Unlock()
		return
	}

	select {
	case provisioningScheduler.semaphore <- struct{}{}:
		provisioningScheduler.inFlight[app.ID] = struct{}{}
	default:
		provisioningScheduler.Unlock()
		return
	}
	provisioningScheduler.Unlock()

	go func(candidate Application) {
		defer func() {
			provisioningScheduler.Lock()
			delete(provisioningScheduler.inFlight, candidate.ID)
			<-provisioningScheduler.semaphore
			provisioningScheduler.Unlock()
		}()
		// Surface active work immediately. Final status is written by the
		// provisioner, while a restarted agent will recover this state.
		updateAppStatus(controlPlaneURL, candidate.ID, "provisioning")
		provisionSingleApp(candidate, controlPlaneURL, controlPlaneRoot, projectsRoot, baseDomain)
	}(app)
}

func provisionSingleApp(app Application, controlPlaneURL, controlPlaneRoot, projectsRoot, baseDomain string) {
	appLog := logger.With(
		slog.String("app_id", app.ID),
		slog.String("app_name", app.Name),
		slog.String("runtime", app.Runtime),
	)
	appLog.Info("starting application provisioning")

	safeName := safeAppName(app.Name)
	if isWorkload(app) {
		// Workloads use their immutable application ID for all runtime resources.
		// The display name remains the public hostname, but can never collide with
		// another workload's Compose project, databases, or credentials.
		safeName = workloadDeploymentName(app)
	}
	appDir := "./" + deploymentDirectory(safeName)
	if err := os.MkdirAll(appDir, 0755); err != nil {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Cannot create deployment directory: %v", time.Now().Format("15:04:05"), err))
		appLog.Error("cannot create deployment directory", slog.String("error", err.Error()))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	if isWorkload(app) {
		provisionWorkloadApp(app, appLog, safeName, appDir, projectsRoot, controlPlaneURL)
		return
	}

	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Provisioning initiated for '%s' (Runtime: %s)", time.Now().Format("15:04:05"), app.Name, app.Runtime))

	if !validCustomDomain(app.CustomDomain) {
		errMsg := fmt.Sprintf("[%s] Security check failed: invalid custom domain", time.Now().Format("15:04:05"))
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Warn("security check failed: unsafe compose or custom domain")
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}
	if _, _, err := runtimeSpecForApplication(app); err != nil {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Invalid runtime configuration: %v", time.Now().Format("15:04:05"), err))
		status := "failed"
		if supportsBlueGreenDeploy(app) && detectActiveBlueGreenSlot(safeName) != "" {
			status = "running"
		}
		updateAppStatus(controlPlaneURL, app.ID, status)
		return
	}

	if app.GithubRepo != "" {
		if err := syncApplicationRepo(app, appDir, safeName, appLog, controlPlaneURL); err != nil {
			updateAppStatus(controlPlaneURL, app.ID, "failed")
			return
		}
	}

	// For a GitHub project, a freshly cloned repository is authoritative. AI
	// files may be written only for an explicitly queued one-time patch; this
	// prevents an old placeholder snapshot from replacing a real monorepo.
	shouldWriteAiFiles := len(app.AiFiles) > 0 &&
		(app.GithubRepo == "" || strings.HasPrefix(app.CommitMessage, "aetherhost-ai-pending:"))
	if shouldWriteAiFiles {
		sanitized, sanitizeErr := sanitizeAiFiles(app.AiFiles)
		if sanitizeErr != nil {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Refusing to deploy invalid AI files: %v", time.Now().Format("15:04:05"), sanitizeErr))
			appLog.Error("invalid ai files", slog.String("error", sanitizeErr.Error()))
			updateAppStatus(controlPlaneURL, app.ID, "failed")
			return
		}
		app.AiFiles = sanitized
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Writing %d application source files...", time.Now().Format("15:04:05"), len(app.AiFiles)))
		for _, f := range app.AiFiles {
			if strings.Contains(f.Path, "..") || strings.HasPrefix(f.Path, "/") {
				continue
			}
			_ = os.MkdirAll(filepath.Dir(fmt.Sprintf("%s/%s", appDir, f.Path)), 0755)
			_ = os.WriteFile(fmt.Sprintf("%s/%s", appDir, f.Path), []byte(f.Content), 0644)
		}

		gitignorePath := fmt.Sprintf("%s/.gitignore", appDir)
		if _, err := os.Stat(gitignorePath); os.IsNotExist(err) {
			_ = os.WriteFile(gitignorePath, []byte("node_modules/\n.env\n.DS_Store\n"), 0644)
		}
	}

	if scanErr := scanSourceTreeForThreats(appDir); scanErr != nil {
		errMsg := fmt.Sprintf("[%s] %v", time.Now().Format("15:04:05"), scanErr)
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("source tree security check failed", slog.String("error", scanErr.Error()))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	// Ensure Cargo.lock exists and is not excluded by .dockerignore if Cargo.toml is present
	if _, err := os.Stat(filepath.Join(appDir, "Cargo.toml")); err == nil {
		if _, err := os.Stat(filepath.Join(appDir, "Cargo.lock")); os.IsNotExist(err) {
			_ = os.WriteFile(filepath.Join(appDir, "Cargo.lock"), []byte(""), 0644)
		}
		dockerignore := filepath.Join(appDir, ".dockerignore")
		if b, err := os.ReadFile(dockerignore); err == nil {
			content := string(b)
			if strings.Contains(content, "Cargo.lock") {
				newContent := strings.ReplaceAll(content, "Cargo.lock\n", "")
				newContent = strings.ReplaceAll(newContent, "Cargo.lock", "")
				_ = os.WriteFile(dockerignore, []byte(newContent), 0644)
			}
		}
	}

	writeEnvFile(app, appDir)

	safeCompose := renderRuntimeCompose(app, safeName, controlPlaneRoot, projectsRoot, baseDomain)
	if safeCompose != "" {
		_ = os.WriteFile(fmt.Sprintf("%s/docker-compose.yml", appDir), []byte(safeCompose), 0644)
	}

	// Commit and push without embedding token in URL
	if app.GithubRepo != "" && app.GithubToken != "" && shouldWriteAiFiles {
		msg := app.CommitMessage
		msg = strings.TrimSpace(strings.TrimPrefix(msg, "aetherhost-ai-pending:"))
		if msg == "" {
			msg = "Update application files by AetherHost"
		}
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Committing changes: '%s' and pushing to GitHub...", time.Now().Format("15:04:05"), msg))
		_ = exec.Command("git", "-C", appDir, "config", "user.name", "AetherHost Agent").Run()
		_ = exec.Command("git", "-C", appDir, "config", "user.email", fmt.Sprintf("agent@aetherhost.%s", baseDomain)).Run()
		_ = exec.Command("git", "-C", appDir, "add", ".").Run()
		_ = exec.Command("git", "-C", appDir, "commit", "-m", msg).Run()

		if out, err := runGitWithToken(app.GithubToken, "-C", appDir, "push", "-u", app.GithubRepo, "HEAD:main"); err != nil {
			appLog.Warn("git push failed", slog.String("output", out))
		} else {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Successfully pushed commit to GitHub main branch.", time.Now().Format("15:04:05")))
		}
	}

	if supportsBlueGreenDeploy(app) {
		deployBlueGreen(app, appLog, safeName, appDir, controlPlaneRoot, projectsRoot, baseDomain, controlPlaneURL)
		return
	}

	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Building updated container image while live service stays online...", time.Now().Format("15:04:05")))
	_ = exec.Command("docker", "network", "create", "aetherhost-net").Run()
	buildCmd := exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "build")
	if buildOut, buildErr := buildCmd.CombinedOutput(); buildErr != nil {
		errMsg := fmt.Sprintf("[%s] Docker build failed (existing container left running):\n%s", time.Now().Format("15:04:05"), string(buildOut))
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("docker compose build failed", slog.String("error", buildErr.Error()), slog.String("output", string(buildOut)))
		if (len(app.AiFiles) > 0 || app.GithubRepo != "") && requestAutoFix(controlPlaneURL, app.ID, string(buildOut)) {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Build failed. AI auto-fix applied; redeploying with corrected files...", time.Now().Format("15:04:05")))
			return
		}
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}
	cmd := exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "up", "-d", "--force-recreate", "--remove-orphans")
	output, err := cmd.CombinedOutput()
	if err != nil {
		errMsg := fmt.Sprintf("[%s] Docker compose failed:\n%s", time.Now().Format("15:04:05"), string(output))
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("docker compose up failed", slog.String("error", err.Error()), slog.String("output", string(output)))
		if (len(app.AiFiles) > 0 || app.GithubRepo != "") && requestAutoFix(controlPlaneURL, app.ID, string(output)) {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Build failed. AI auto-fix applied; redeploying with corrected files...", time.Now().Format("15:04:05")))
			return
		}
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	healthPass := waitForRuntimeHealth(app, appLog, safeName, controlPlaneURL)
	statusStr := "running"
	containerName := fmt.Sprintf("aetherhost-%s-app-1", safeName)
	if !healthPass {
		cLogs, _ := exec.Command("docker", "logs", "--tail", "50", containerName).CombinedOutput()
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Readiness check timed out.\nContainer output:\n%s", time.Now().Format("15:04:05"), string(cLogs)))
		appLog.Warn("readiness check timed out; tearing down container")
		_ = exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "down").Run()
		statusStr = "failed"
	} else {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Application is healthy, routed via Traefik, and serving traffic on http://%s.%s!", time.Now().Format("15:04:05"), safeName, baseDomain))
		cLogs, _ := exec.Command("docker", "logs", "--tail", "25", containerName).CombinedOutput()
		if len(cLogs) > 0 {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Recent container output:\n%s", time.Now().Format("15:04:05"), string(cLogs)))
		}
	}

	updateAppStatus(controlPlaneURL, app.ID, statusStr)
	appLog.Info("application provisioning finished", slog.String("final_status", statusStr))
}

func provisionWorkloadApp(app Application, appLog *slog.Logger, safeName, appDir, projectsRoot, controlPlaneURL string) {
	workloadName := app.DockerImage
	if app.Runtime == "wordpress" {
		workloadName = "platform-managed WordPress profile"
	}
	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Provisioning Workload: %s", time.Now().Format("15:04:05"), workloadName))
	appLog.Info("provisioning contract workload", slog.String("profile", app.Runtime), slog.String("image", workloadName))

	credentials, err := workloadCredentialsFor(appDir)
	if err != nil {
		errMsg := fmt.Sprintf("[%s] Workload credential setup failed: %v", time.Now().Format("15:04:05"), err)
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("workload credential setup failed", slog.String("error", err.Error()))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}
	plan, err := buildWorkloadWithIdentity(app, safeName, credentials.PostgresPassword, credentials.MariaDbPassword, credentials.RedisPassword)
	if err != nil {
		errMsg := fmt.Sprintf("[%s] Workload build failed: %v", time.Now().Format("15:04:05"), err)
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("workload build failed", slog.String("error", err.Error()))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}
	compose, err := bindWorkloadConfigFiles(plan.Compose, projectsRoot, safeName, plan.ConfigFiles)
	if err != nil {
		errMsg := fmt.Sprintf("[%s] Workload configuration setup failed: %v", time.Now().Format("15:04:05"), err)
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("workload configuration setup failed", slog.String("error", err.Error()))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	_ = os.WriteFile(fmt.Sprintf("%s/docker-compose.yml", appDir), []byte(compose), 0644)
	_ = os.WriteFile(fmt.Sprintf("%s/workload.env", appDir), []byte(plan.AppEnv), 0600)
	if plan.WordPressEnv != "" {
		_ = os.WriteFile(fmt.Sprintf("%s/wordpress.env", appDir), []byte(plan.WordPressEnv), 0600)
	}
	if plan.PostgresEnv != "" {
		_ = os.WriteFile(fmt.Sprintf("%s/postgres.env", appDir), []byte(plan.PostgresEnv), 0600)
	}
	if plan.MariaDbEnv != "" {
		_ = os.WriteFile(fmt.Sprintf("%s/mariadb.env", appDir), []byte(plan.MariaDbEnv), 0600)
	}
	if plan.RedisEnv != "" {
		_ = os.WriteFile(fmt.Sprintf("%s/redis.env", appDir), []byte(plan.RedisEnv), 0600)
	}
	for path, contents := range plan.ConfigFiles {
		if err := os.WriteFile(filepath.Join(appDir, path), []byte(contents), 0644); err != nil {
			errMsg := fmt.Sprintf("[%s] Workload config write failed: %v", time.Now().Format("15:04:05"), err)
			sendAppLog(controlPlaneURL, app.ID, errMsg)
			appLog.Error("workload config write failed", slog.String("path", path), slog.String("error", err.Error()))
			updateAppStatus(controlPlaneURL, app.ID, "failed")
			return
		}
	}

	_ = exec.Command("docker", "network", "create", "aetherhost-net").Run()

	// Pull updated image layers so changes to tag or latest are downloaded.
	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Pulling workload images ...", time.Now().Format("15:04:05")))
	pullCmd := exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "pull")
	pullOut, pullErr := pullCmd.CombinedOutput()
	if pullErr == nil && len(pullOut) > 0 {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Image pull completed:\n%s", time.Now().Format("15:04:05"), strings.TrimSpace(string(pullOut))))
	}

	cmd := exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "up", "-d")
	output, err := cmd.CombinedOutput()
	if err != nil {
		errMsg := fmt.Sprintf("[%s] Docker compose failed:\n%s", time.Now().Format("15:04:05"), string(output))
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("failed to run workload docker compose", slog.String("error", err.Error()), slog.String("output", string(output)))
		_ = exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "down").Run()
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Workload containers launched. Checking health probes...", time.Now().Format("15:04:05")))

	healthPass := true
	if plan.HealthPath != "" {
		appLog.Info("waiting for workload health check", slog.String("health_path", plan.HealthPath))
		healthPass = false
		for i := 0; i < 120; i++ {
			if probeIngressNetwork(plan.Alias, plan.Port, plan.HealthPath) == nil {
				healthPass = true
				break
			}
			time.Sleep(2 * time.Second)
		}
	}

	statusStr := "running"
	if !healthPass {
		appLog.Warn("workload health check failed; tearing down")
		diagnostics := workloadDiagnostics(plan)
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Workload readiness check failed. Captured diagnostics before cleanup:\n%s", time.Now().Format("15:04:05"), diagnostics))
		_ = exec.Command("docker", "compose", "-f", fmt.Sprintf("%s/docker-compose.yml", appDir), "-p", "aetherhost-"+safeName, "down").Run()
		statusStr = "failed"
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Health check failed for workload. Containers were removed after diagnostic capture.", time.Now().Format("15:04:05")))
	} else {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Workload is healthy and serving requests!", time.Now().Format("15:04:05")))
	}

	updateAppStatus(controlPlaneURL, app.ID, statusStr)
	appLog.Info("workload provisioning finished", slog.String("final_status", statusStr))
}

func renderRuntimeCompose(app Application, safeName, controlPlaneRoot, projectsRoot, baseDomain string) string {
	hostRule := traefikHostRule(safeName, baseDomain, app.CustomDomain)

	tlsLabels := ""
	if baseDomain != "localhost" && baseDomain != "127.0.0.1" && !strings.HasSuffix(baseDomain, ".localhost") && baseDomain != "" {
		tlsLabels = fmt.Sprintf("\n      - \"traefik.http.routers.%s-app.entrypoints=websecure\"\n      - \"traefik.http.routers.%s-app.tls.certresolver=letsencrypt\"", safeName, safeName)
	}

	if app.Runtime == "github" && app.GithubRepo != "" {
		dataMount, dataVolume := persistentAppDataCompose(app)
		return fmt.Sprintf(`
services:
  app:
    build: .
    env_file: .env
%s    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=aetherhost-net"
      - "traefik.http.routers.%s-app.rule=%s"%s
      - "traefik.http.services.%s-app.loadbalancer.server.port=3000"
    networks:
      - aetherhost-net
networks:
  aetherhost-net:
    external: true
%s`, dataMount, safeName, hostRule, tlsLabels, safeName, dataVolume)
	}

	if app.Runtime == "docker" {
		return renderDockerRuntimeCompose(app, safeName, projectsRoot, hostRule, tlsLabels)
	}

	img, startCmd, _ := runtimeSpecForApplication(app)
	return fmt.Sprintf(`
services:
  app:
    image: %s
    command: sh -c "%s"
    volumes:
      - %s/%s:/app
    working_dir: /app
    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=aetherhost-net"
      - "traefik.http.routers.%s-app.rule=%s"%s
      - "traefik.http.services.%s-app.loadbalancer.server.port=3000"
    networks:
      - aetherhost-net
networks:
  aetherhost-net:
    external: true
`, img, startCmd, projectsRoot, safeName, safeName, hostRule, tlsLabels, safeName)
}

func waitForRuntimeHealth(app Application, appLog *slog.Logger, safeName, controlPlaneURL string) bool {
	containerName := fmt.Sprintf("aetherhost-%s-app-1", safeName)
	return waitForRuntimeHealthForContainer(app, appLog, safeName, containerName, controlPlaneURL)
}

func waitForRuntimeHealthForContainer(app Application, appLog *slog.Logger, safeName, containerName, controlPlaneURL string) bool {
	appDir := filepath.Join("deployments", safeName)
	port := detectAppPort(app, appDir)
	if port == 0 {
		port = 3000
	}

	candidatePaths := []string{}
	if app.HealthPath != "" && healthPathPattern.MatchString(app.HealthPath) {
		candidatePaths = append(candidatePaths, app.HealthPath)
	}
	for _, p := range []string{"/health", "/ready", "/", "/api/health"} {
		if app.HealthPath != p {
			candidatePaths = append(candidatePaths, p)
		}
	}
	requiredPaths := []string{}
	// An explicitly configured non-default health route is a contract, not a
	// best-effort probe. For repository deployments, also require a declared
	// API health endpoint when the source advertises one. This prevents a
	// placeholder home page from being reported as a successful monorepo deploy.
	if app.HealthPath != "" && app.HealthPath != "/health" && app.HealthPath != "/" {
		requiredPaths = append(requiredPaths, app.HealthPath)
	}
	if app.GithubRepo != "" {
		requiredPaths = appendUniquePaths(requiredPaths, inferRepositoryHealthPaths(appDir))
	}

	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Probing readiness for container %s on port %d...", time.Now().Format("15:04:05"), containerName, port))
	appLog.Info("probing readiness for container", slog.String("container", containerName), slog.Int("port", port))

	maxAttempts := 45
	if app.Runtime == "docker" || app.Runtime == "github" {
		maxAttempts = 120 // up to ~4 min: apps that boot a database first need it
	}

	for i := 0; i < maxAttempts; i++ {
		if len(requiredPaths) > 0 {
			allRequiredPathsReady := true
			for _, path := range requiredPaths {
				if probeContainer(containerName, fmt.Sprintf("http://127.0.0.1:%d%s", port, path)) != nil {
					allRequiredPathsReady = false
					break
				}
			}
			if allRequiredPathsReady {
				appLog.Info("container passed required readiness checks", slog.String("container", containerName), slog.Any("paths", requiredPaths))
				return true
			}
			time.Sleep(2 * time.Second)
			continue
		}

		// Method 1: probeContainer via alpine:3.20 (netns attached, zero dependency on target container tools)
		for _, path := range candidatePaths {
			if probeContainer(containerName, fmt.Sprintf("http://127.0.0.1:%d%s", port, path)) == nil {
				appLog.Info("container ready via probeContainer", slog.String("container", containerName), slog.Int("port", port), slog.String("path", path))
				return true
			}
		}

		// Method 2: node fetch fallback inside container
		if exec.Command("docker", "exec", containerName, "node", "-e", fmt.Sprintf("fetch('http://127.0.0.1:%d/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))", port)).Run() == nil ||
			exec.Command("docker", "exec", containerName, "node", "-e", fmt.Sprintf("fetch('http://127.0.0.1:%d/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))", port)).Run() == nil {
			appLog.Info("container ready via internal node fetch", slog.String("container", containerName))
			return true
		}

		// Method 3: python fallback inside container
		if app.Runtime == "python" {
			if exec.Command("docker", "exec", containerName, "python", "-c", fmt.Sprintf("import urllib.request; urllib.request.urlopen('http://127.0.0.1:%d/')", port)).Run() == nil {
				appLog.Info("container ready via python urlopen", slog.String("container", containerName))
				return true
			}
		}

		time.Sleep(2 * time.Second)
	}
	return false
}

func appendUniquePaths(paths []string, additions []string) []string {
	for _, addition := range additions {
		found := false
		for _, path := range paths {
			if path == addition {
				found = true
				break
			}
		}
		if !found {
			paths = append(paths, addition)
		}
	}
	return paths
}

// inferRepositoryHealthPaths looks for well-known API health routes in a
// bounded source scan. It never runs repository code. A detected route becomes
// mandatory during readiness checks, rather than accepting the homepage alone.
func inferRepositoryHealthPaths(appDir string) []string {
	paths := []string{"/api/v1/health", "/api/health"}
	found := make([]string, 0, len(paths))
	seen := make(map[string]bool)
	filesScanned := 0

	_ = filepath.WalkDir(appDir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry == nil {
			return nil
		}
		if entry.IsDir() {
			name := entry.Name()
			if name == ".git" || name == "node_modules" || name == ".next" || name == "dist" || name == "build" {
				return filepath.SkipDir
			}
			return nil
		}
		if filesScanned >= 200 {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil || info.Size() > 256*1024 {
			return nil
		}
		extension := strings.ToLower(filepath.Ext(path))
		if extension != ".js" && extension != ".mjs" && extension != ".cjs" && extension != ".ts" && extension != ".tsx" && extension != ".json" && extension != ".py" {
			return nil
		}
		filesScanned++
		content, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		for _, healthPath := range paths {
			if !seen[healthPath] && strings.Contains(string(content), healthPath) {
				seen[healthPath] = true
				found = append(found, healthPath)
			}
		}
		return nil
	})

	return found
}
