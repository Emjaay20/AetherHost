package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestGitHubNpmFallbackDockerIntegration(t *testing.T) {
	if os.Getenv("AETHERHOST_DOCKER_INTEGRATION") != "1" {
		t.Skip("set AETHERHOST_DOCKER_INTEGRATION=1 to exercise Docker")
	}
	dir := t.TempDir()
	writeBuildFixture(t, dir, "package.json", `{"name":"fallback-fixture","version":"1.0.0","scripts":{"build":"node build.js","start":"node start.js"}}`)
	writeBuildFixture(t, dir, "package-lock.json", `{"name":"fallback-fixture","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fallback-fixture","version":"1.0.0"}}}`)
	writeBuildFixture(t, dir, "build.js", `require('fs').writeFileSync('built.txt',process.env.PUBLIC_FIXTURE||'missing')`)
	writeBuildFixture(t, dir, "start.js", `const f=require('fs'); if(f.readFileSync('built.txt','utf8')!=='runtime-value'||f.existsSync('.env')) process.exit(1); console.log('fixture passed')`)
	writeBuildFixture(t, dir, ".env", "DO_NOT_INCLUDE=fixture\n")
	dockerfile, cleanup, err := prepareGitHubBuildFallback(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	image := fmt.Sprintf("aetherhost-fallback-test:%d", time.Now().UnixNano())
	defer exec.Command("docker", "image", "rm", image).Run()
	build := exec.Command("docker", "build", "-f", filepath.Join(dir, dockerfile), "-t", image, dir)
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("docker build: %v\n%s", err, out)
	}
	run := exec.Command("docker", "run", "--rm", "--network", "none", "-e", "PUBLIC_FIXTURE=runtime-value", image)
	if out, err := run.CombinedOutput(); err != nil {
		t.Fatalf("docker runtime: %v\n%s", err, out)
	}
}
