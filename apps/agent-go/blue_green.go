package main

import (
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	slotBlue   = "blue"
	slotGreen  = "green"
	slotLegacy = "legacy"
)

// supportsBlueGreenDeploy returns true for single-service app runtimes where
// two alternating Docker Compose projects (blue / green) can run side-by-side
// behind Traefik for zero-downtime atomic cutovers.
func supportsBlueGreenDeploy(app Application) bool {
	if app.Runtime == "docker" || app.Runtime == "wordpress" || app.DockerCompose != "" {
		return false
	}
	return true
}

func blueGreenProjectName(safeName, slot string) string {
	if slot == slotLegacy || slot == "" {
		return "aetherhost-" + safeName
	}
	return fmt.Sprintf("aetherhost-%s-%s", safeName, slot)
}

func blueGreenContainerName(safeName, slot string) string {
	return fmt.Sprintf("%s-app-1", blueGreenProjectName(safeName, slot))
}

func blueGreenComposeFile(appDir, slot string) string {
	if slot == slotLegacy || slot == "" {
		return filepath.Join(appDir, "docker-compose.yml")
	}
	return filepath.Join(appDir, fmt.Sprintf("docker-compose.%s.yml", slot))
}

// nextBlueGreenSlot selects the standby slot opposite the currently active one.
func nextBlueGreenSlot(activeSlot string) string {
	if activeSlot == slotBlue {
		return slotGreen
	}
	return slotBlue
}

func isContainerRunning(containerName string) bool {
	out, err := exec.Command("docker", "inspect", "-f", "{{.State.Running}}", containerName).Output()
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(out)) == "true"
}

// detectActiveBlueGreenSlot inspects Docker to find which slot is currently serving traffic.
func detectActiveBlueGreenSlot(safeName string) string {
	if isContainerRunning(blueGreenContainerName(safeName, slotGreen)) {
		return slotGreen
	}
	if isContainerRunning(blueGreenContainerName(safeName, slotBlue)) {
		return slotBlue
	}
	if isContainerRunning(blueGreenContainerName(safeName, slotLegacy)) {
		return slotLegacy
	}
	return ""
}

// resolveTraefikHealthPath picks a safe active Traefik healthcheck path only
// when explicitly configured or declared by the repository. Returning "" omits
// Traefik's active HTTP healthcheck so apps without /api/health are never
// falsely marked 503 Unhealthy.
func resolveTraefikHealthPath(app Application, appDir string) string {
	if app.HealthPath != "" && healthPathPattern.MatchString(app.HealthPath) {
		return app.HealthPath
	}
	if app.GithubRepo != "" {
		if inferred := inferRepositoryHealthPaths(appDir); len(inferred) > 0 && healthPathPattern.MatchString(inferred[0]) {
			return inferred[0]
		}
	}
	return ""
}

func traefikHostRule(safeName, baseDomain, customDomain string) string {
	rule := "Host(`" + safeName + "." + baseDomain + "`)"
	trimmed := strings.TrimSpace(customDomain)
	if trimmed != "" {
		rule += " || Host(`" + trimmed + "`)"
		if !strings.HasPrefix(trimmed, "www.") && strings.Count(trimmed, ".") == 1 {
			rule += " || Host(`www." + trimmed + "`)"
		}
	}
	return rule
}

// renderBlueGreenCompose renders a slot-isolated Docker Compose definition that
// joins the shared <safeName>-app Traefik router/service load-balancer pool.
// Sharing the router and service name avoids duplicate-priority router
// collisions in Traefik and allows seamless zero-downtime cutovers (including
// the first migration from a legacy container).
func renderBlueGreenCompose(app Application, safeName, slot, controlPlaneRoot, projectsRoot, baseDomain string, port int, healthPath string) string {
	if port <= 0 {
		port = 3000
	}
	routerName := fmt.Sprintf("%s-app", safeName)

	hostRule := traefikHostRule(safeName, baseDomain, app.CustomDomain)

	tlsLabels := ""
	if baseDomain != "localhost" && baseDomain != "127.0.0.1" && !strings.HasSuffix(baseDomain, ".localhost") && baseDomain != "" {
		tlsLabels = fmt.Sprintf(
			"\n      - \"traefik.http.routers.%s.entrypoints=websecure\"\n      - \"traefik.http.routers.%s.tls.certresolver=letsencrypt\"",
			routerName, routerName,
		)
	}

	hcLabels := ""
	if healthPath != "" && healthPathPattern.MatchString(healthPath) {
		hcLabels = fmt.Sprintf(
			"\n      - \"traefik.http.services.%s.loadbalancer.healthcheck.path=%s\"\n      - \"traefik.http.services.%s.loadbalancer.healthcheck.interval=2s\"\n      - \"traefik.http.services.%s.loadbalancer.healthcheck.timeout=2s\"",
			routerName, healthPath, routerName, routerName,
		)
	}

	if app.Runtime == "github" && app.GithubRepo != "" {
		dataMount, dataVolume := persistentAppDataCompose(app)
		return fmt.Sprintf(`
services:
  app:
    build: .
    env_file: .env
    restart: unless-stopped
%s    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=aetherhost-net"
      - "traefik.http.routers.%s.rule=%s"%s
      - "traefik.http.services.%s.loadbalancer.server.port=%d"%s
    networks:
      - aetherhost-net
networks:
  aetherhost-net:
    external: true
%s`, dataMount, routerName, hostRule, tlsLabels, routerName, port, hcLabels, dataVolume)
	}

	img, startCmd, _ := runtimeSpecForApplication(app)
	return fmt.Sprintf(`
services:
  app:
    image: %s
    command: sh -c "%s"
    restart: unless-stopped
    volumes:
      - %s/%s:/app
    working_dir: /app
    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=aetherhost-net"
      - "traefik.http.routers.%s.rule=%s"%s
      - "traefik.http.services.%s.loadbalancer.server.port=%d"%s
    networks:
      - aetherhost-net
networks:
  aetherhost-net:
    external: true
`, img, startCmd, projectsRoot, safeName, routerName, hostRule, tlsLabels, routerName, port, hcLabels)
}

func stopAndRemoveSlot(appDir, safeName, slot string) {
	if slot == "" {
		return
	}
	project := blueGreenProjectName(safeName, slot)
	composeFile := blueGreenComposeFile(appDir, slot)
	if _, err := os.Stat(composeFile); err == nil {
		// Graceful drain (15s SIGTERM) before removing the old container.
		_ = exec.Command("docker", "compose", "-f", composeFile, "-p", project, "stop", "-t", "15").Run()
		_ = exec.Command("docker", "compose", "-f", composeFile, "-p", project, "down", "--remove-orphans").Run()
		return
	}
	// Fallback if the compose file for a legacy slot no longer exists.
	cName := blueGreenContainerName(safeName, slot)
	_ = exec.Command("docker", "stop", "-t", "15", cName).Run()
	_ = exec.Command("docker", "rm", "-f", cName).Run()
}

// deployBlueGreen performs a zero-downtime blue-green deployment:
//  1. Builds the standby slot while the active slot keeps serving live traffic.
//  2. Boots the standby slot alongside the active slot.
//  3. Probes readiness on the standby slot before cutting over.
//  4. On failure, tears down ONLY the standby slot so the live site stays online.
//  5. On success, waits briefly for Traefik to mark the new slot healthy, then
//     gracefully drains and removes the previous slot.
func deployBlueGreen(app Application, appLog *slog.Logger, safeName, appDir, controlPlaneRoot, projectsRoot, baseDomain, controlPlaneURL string) {
	activeSlot := detectActiveBlueGreenSlot(safeName)
	targetSlot := nextBlueGreenSlot(activeSlot)
	targetProject := blueGreenProjectName(safeName, targetSlot)
	targetContainer := blueGreenContainerName(safeName, targetSlot)
	targetComposeFile := blueGreenComposeFile(appDir, targetSlot)

	port := detectAppPort(app, appDir)
	if port == 0 {
		port = 3000
	}
	healthPath := resolveTraefikHealthPath(app, appDir)

	generatedDockerfile := ""
	if app.Runtime == "github" && app.GithubRepo != "" {
		var cleanup func()
		var err error
		generatedDockerfile, cleanup, err = prepareGitHubBuildFallback(appDir)
		if err != nil {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Cannot automatically build this repository: %v", time.Now().Format("15:04:05"), err))
			if activeSlot != "" {
				updateAppStatus(controlPlaneURL, app.ID, "running")
			} else {
				updateAppStatus(controlPlaneURL, app.ID, "failed")
			}
			return
		}
		defer cleanup()
		if generatedDockerfile != "" {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] No Dockerfile found; using the npm runtime profile. The build runs at container startup using the app's environment settings.", time.Now().Format("15:04:05")))
		}
	}
	composeContent := renderBlueGreenCompose(app, safeName, targetSlot, controlPlaneRoot, projectsRoot, baseDomain, port, healthPath)
	if generatedDockerfile != "" {
		composeContent = strings.Replace(composeContent, "    build: .\n", fmt.Sprintf("    build:\n      context: .\n      dockerfile: %s\n", generatedDockerfile), 1)
	}
	if err := os.WriteFile(targetComposeFile, []byte(composeContent), 0644); err != nil {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Failed to write slot compose file: %v", time.Now().Format("15:04:05"), err))
		updateAppStatus(controlPlaneURL, app.ID, "failed")
		return
	}

	_ = exec.Command("docker", "network", "create", "aetherhost-net").Run()

	if activeSlot != "" {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Zero-downtime deploy: building '%s' slot while '%s' continues serving live traffic...", time.Now().Format("15:04:05"), targetSlot, activeSlot))
	} else {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Building '%s' slot image via Docker Compose...", time.Now().Format("15:04:05"), targetSlot))
	}

	// Step 1: Build standby image while active container keeps serving 100% of traffic.
	buildCmd := exec.Command("docker", "compose", "-f", targetComposeFile, "-p", targetProject, "build")
	buildOut, buildErr := buildCmd.CombinedOutput()
	if buildErr != nil {
		errMsg := fmt.Sprintf("[%s] Docker build failed (previous live slot '%s' left untouched):\n%s", time.Now().Format("15:04:05"), activeSlot, string(buildOut))
		sendAppLog(controlPlaneURL, app.ID, errMsg)
		appLog.Error("blue-green build failed", slog.String("error", buildErr.Error()), slog.String("output", string(buildOut)))
		if (len(app.AiFiles) > 0 || app.GithubRepo != "") && requestAutoFix(controlPlaneURL, app.ID, string(buildOut)) {
			sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Build failed. AI auto-fix applied; redeploying with corrected files...", time.Now().Format("15:04:05")))
			return
		}
		if activeSlot != "" {
			updateAppStatus(controlPlaneURL, app.ID, "running")
		} else {
			updateAppStatus(controlPlaneURL, app.ID, "failed")
		}
		return
	}

	// Step 2: Start standby container alongside active slot.
	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Starting '%s' slot container alongside live traffic...", time.Now().Format("15:04:05"), targetSlot))
	upCmd := exec.Command("docker", "compose", "-f", targetComposeFile, "-p", targetProject, "up", "-d", "--force-recreate", "--remove-orphans")
	upOut, upErr := upCmd.CombinedOutput()
	if upErr != nil {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Failed to start '%s' slot (live traffic unaffected):\n%s", time.Now().Format("15:04:05"), targetSlot, string(upOut)))
		stopAndRemoveSlot(appDir, safeName, targetSlot)
		if activeSlot != "" {
			updateAppStatus(controlPlaneURL, app.ID, "running")
		} else {
			updateAppStatus(controlPlaneURL, app.ID, "failed")
		}
		return
	}

	// Step 3: Probe readiness on the new standby container before draining the old one.
	healthPass := waitForRuntimeHealthForContainer(app, appLog, safeName, targetContainer, controlPlaneURL)
	if !healthPass {
		cLogs, _ := exec.Command("docker", "logs", "--tail", "50", targetContainer).CombinedOutput()
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Readiness check failed on '%s' slot; rolling back standby and keeping '%s' live.\nContainer output:\n%s", time.Now().Format("15:04:05"), targetSlot, activeSlot, string(cLogs)))
		appLog.Warn("blue-green readiness failed; removing standby slot only", slog.String("failed_slot", targetSlot), slog.String("active_slot", activeSlot))
		stopAndRemoveSlot(appDir, safeName, targetSlot)
		if activeSlot != "" {
			updateAppStatus(controlPlaneURL, app.ID, "running")
		} else {
			updateAppStatus(controlPlaneURL, app.ID, "failed")
		}
		return
	}

	// Step 4: Allow Traefik to observe the healthy target slot, then gracefully drain old slot(s).
	if activeSlot != "" {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] '%s' slot passed readiness; cutting over Traefik traffic and draining '%s'...", time.Now().Format("15:04:05"), targetSlot, activeSlot))
		time.Sleep(4 * time.Second)
		stopAndRemoveSlot(appDir, safeName, activeSlot)
		if activeSlot != slotLegacy && isContainerRunning(blueGreenContainerName(safeName, slotLegacy)) {
			stopAndRemoveSlot(appDir, safeName, slotLegacy)
		}
	}

	sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Application is healthy on '%s' slot, routed via Traefik with zero downtime on https://%s.%s!", time.Now().Format("15:04:05"), targetSlot, safeName, baseDomain))
	cLogs, _ := exec.Command("docker", "logs", "--tail", "25", targetContainer).CombinedOutput()
	if len(cLogs) > 0 {
		sendAppLog(controlPlaneURL, app.ID, fmt.Sprintf("[%s] Recent container output:\n%s", time.Now().Format("15:04:05"), string(cLogs)))
	}

	updateAppStatus(controlPlaneURL, app.ID, "running")
	appLog.Info("zero-downtime blue-green deployment finished", slog.String("active_slot", targetSlot))
}
