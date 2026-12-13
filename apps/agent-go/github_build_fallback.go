package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// prepareGitHubBuildFallback never changes repository-owned files. It supports
// only unambiguous, single-package npm projects with an explicit start script.
// Dockerfile and Dockerfile-specific ignore rules exist only for this build.
func prepareGitHubBuildFallback(appDir string) (string, func(), error) {
	noop := func() {}
	if _, err := os.Lstat(filepath.Join(appDir, "Dockerfile")); err == nil {
		return "", noop, nil
	} else if !os.IsNotExist(err) {
		return "", noop, err
	}
	for _, name := range []string{"pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"} {
		if _, err := os.Lstat(filepath.Join(appDir, name)); err == nil {
			return "", noop, fmt.Errorf("automatic build supports only a single npm package-lock.json; provide a Dockerfile for %s", name)
		} else if !os.IsNotExist(err) {
			return "", noop, err
		}
	}
	for _, name := range []string{"package.json", "package-lock.json"} {
		info, err := os.Lstat(filepath.Join(appDir, name))
		if err != nil || !info.Mode().IsRegular() {
			return "", noop, fmt.Errorf("automatic build requires regular root package.json and package-lock.json files; otherwise provide a Dockerfile")
		}
	}
	data, err := os.ReadFile(filepath.Join(appDir, "package.json"))
	if err != nil {
		return "", noop, err
	}
	var manifest struct {
		Scripts        map[string]string `json:"scripts"`
		Workspaces     json.RawMessage   `json:"workspaces"`
		PackageManager string            `json:"packageManager"`
	}
	if json.Unmarshal(data, &manifest) != nil || strings.TrimSpace(manifest.Scripts["start"]) == "" {
		return "", noop, fmt.Errorf("automatic npm build requires a valid package.json with an explicit start script; otherwise provide a Dockerfile")
	}
	if len(manifest.Workspaces) > 0 && string(manifest.Workspaces) != "null" || manifest.PackageManager != "" && !strings.HasPrefix(manifest.PackageManager, "npm@") {
		return "", noop, fmt.Errorf("automatic build does not support workspaces or non-npm package managers; provide a Dockerfile")
	}
	var ignore string
	ignorePath := filepath.Join(appDir, ".dockerignore")
	if info, err := os.Lstat(ignorePath); err == nil {
		if !info.Mode().IsRegular() || info.Size() > 1024*1024 {
			return "", noop, fmt.Errorf("invalid .dockerignore; provide a regular file under 1 MiB")
		}
		b, err := os.ReadFile(ignorePath)
		if err != nil {
			return "", noop, err
		}
		ignore = string(b)
	} else if !os.IsNotExist(err) {
		return "", noop, err
	}
	dir, err := os.MkdirTemp(appDir, ".aetherhost-build-")
	if err != nil {
		return "", noop, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	command := "exec npm start"
	if strings.TrimSpace(manifest.Scripts["build"]) != "" {
		command = "npm run build && exec npm start"
	}
	dockerfile := `FROM node:22-bookworm-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund && chown -R node:node /app
COPY --chown=node:node . .
USER node
CMD ["sh", "-c", "` + command + `"]
`
	// Append exclusions last so an application ignore file cannot re-include
	// platform environment files or credentials into the build context.
	ignore += "\n.git\n**/.git\nnode_modules\n**/node_modules\n.next\n**/.next\n.env\n.env.*\n**/.env\n**/.env.*\n.npmrc\n**/.npmrc\n.aetherhost-build-*\n"
	path := filepath.Join(dir, "Dockerfile")
	if err := os.WriteFile(path, []byte(dockerfile), 0600); err != nil {
		cleanup()
		return "", noop, err
	}
	if err := os.WriteFile(path+".dockerignore", []byte(ignore), 0600); err != nil {
		cleanup()
		return "", noop, err
	}
	return filepath.ToSlash(filepath.Join(filepath.Base(dir), "Dockerfile")), cleanup, nil
}
