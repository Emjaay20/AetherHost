package main

import (
	"fmt"
	"log/slog"
	"os/exec"
)

func suspendApps(controlPlaneURL string) {
	suspApps, err := fetchApplicationsByStatus(controlPlaneURL, "suspending")
	if err != nil {
		logger.Warn("failed to poll suspending applications", slog.String("error", err.Error()))
		return
	}

	for _, app := range suspApps {
		safeName := safeAppName(app.Name)
		appLog := logger.With(
			slog.String("app_id", app.ID),
			slog.String("app_name", app.Name),
			slog.String("safe_name", safeName),
		)
		appLog.Info("suspending container")

		appDir := fmt.Sprintf("./deployments/%s", safeName)
		for _, slot := range []string{slotLegacy, slotBlue, slotGreen} {
			composeFile := blueGreenComposeFile(appDir, slot)
			project := blueGreenProjectName(safeName, slot)
			_ = exec.Command("docker", "compose", "-f", composeFile, "-p", project, "stop").Run()
		}

		updateAppStatus(controlPlaneURL, app.ID, "suspended")
		appLog.Info("workload suspended")
	}
}
