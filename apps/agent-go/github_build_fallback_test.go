package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeBuildFixture(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestGitHubBuildFallbackNpm(t *testing.T) {
	dir := t.TempDir()
	writeBuildFixture(t, dir, "package.json", `{"scripts":{"build":"next build","start":"next start"}}`)
	writeBuildFixture(t, dir, "package-lock.json", `{}`)
	writeBuildFixture(t, dir, ".dockerignore", "ignored-by-repository\n!.env\n")
	file, cleanup, err := prepareGitHubBuildFallback(dir)
	if err != nil {
		t.Fatal(err)
	}
	if file == "" {
		t.Fatal("expected generated Dockerfile")
	}
	dockerfile, err := os.ReadFile(filepath.Join(dir, file))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(dockerfile), "npm run build && exec npm start") {
		t.Fatal("build must receive runtime environment before starting")
	}
	ignore, err := os.ReadFile(filepath.Join(dir, file) + ".dockerignore")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(ignore), "ignored-by-repository") || strings.LastIndex(string(ignore), "\n.env\n") < strings.Index(string(ignore), "!.env") {
		t.Fatal("repository ignore rules and enforced secret exclusions must be preserved")
	}
	cleanup()
	if _, err := os.Stat(filepath.Join(dir, file)); !os.IsNotExist(err) {
		t.Fatal("generated build files not removed")
	}
	if _, err := os.Stat(filepath.Join(dir, "Dockerfile")); !os.IsNotExist(err) {
		t.Fatal("repository Dockerfile was modified")
	}
}

func TestGitHubBuildFallbackRespectsDockerfile(t *testing.T) {
	dir := t.TempDir()
	writeBuildFixture(t, dir, "Dockerfile", "FROM scratch\n")
	file, cleanup, err := prepareGitHubBuildFallback(dir)
	defer cleanup()
	if err != nil || file != "" {
		t.Fatalf("existing Dockerfile must be used: %q %v", file, err)
	}
}

func TestGitHubBuildFallbackStartsWithoutBuildScript(t *testing.T) {
	dir := t.TempDir()
	writeBuildFixture(t, dir, "package.json", `{"scripts":{"start":"node server.js"}}`)
	writeBuildFixture(t, dir, "package-lock.json", `{}`)
	file, cleanup, err := prepareGitHubBuildFallback(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	contents, err := os.ReadFile(filepath.Join(dir, file))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(contents), "npm run build") || !strings.Contains(string(contents), "exec npm start") {
		t.Fatal("must run only the defined start script")
	}
}

func TestGitHubBuildFallbackRejectsSymlinkedManifest(t *testing.T) {
	dir := t.TempDir()
	writeBuildFixture(t, dir, "real.json", `{"scripts":{"start":"node server.js"}}`)
	writeBuildFixture(t, dir, "package-lock.json", `{}`)
	if err := os.Symlink("real.json", filepath.Join(dir, "package.json")); err != nil {
		t.Fatal(err)
	}
	_, cleanup, err := prepareGitHubBuildFallback(dir)
	defer cleanup()
	if err == nil {
		t.Fatal("symlinked manifest must not be followed")
	}
}

func TestGitHubBuildFallbackRejectsAmbiguousProjects(t *testing.T) {
	cases := []struct{ name, manifest, extra string }{
		{"missing start", `{"scripts":{"build":"next build"}}`, ""},
		{"workspace", `{"workspaces":["apps/*"],"scripts":{"start":"node server.js"}}`, ""},
		{"pnpm", `{"scripts":{"start":"node server.js"}}`, "pnpm-lock.yaml"},
		{"invalid json", `{`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			writeBuildFixture(t, dir, "package.json", tc.manifest)
			writeBuildFixture(t, dir, "package-lock.json", `{}`)
			if tc.extra != "" {
				writeBuildFixture(t, dir, tc.extra, "")
			}
			_, cleanup, err := prepareGitHubBuildFallback(dir)
			defer cleanup()
			if err == nil {
				t.Fatal("ambiguous or unsupported project must fail closed")
			}
		})
	}
}
