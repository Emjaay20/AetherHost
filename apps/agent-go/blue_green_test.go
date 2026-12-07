package main

import (
	"strings"
	"testing"
)

func TestNextBlueGreenSlot(t *testing.T) {
	cases := []struct {
		active string
		want   string
	}{
		{"", slotBlue},
		{slotLegacy, slotBlue},
		{slotBlue, slotGreen},
		{slotGreen, slotBlue},
	}
	for _, tc := range cases {
		if got := nextBlueGreenSlot(tc.active); got != tc.want {
			t.Fatalf("nextBlueGreenSlot(%q) = %q, want %q", tc.active, got, tc.want)
		}
	}
}

func TestSupportsBlueGreenDeploy(t *testing.T) {
	if !supportsBlueGreenDeploy(Application{Runtime: "github", GithubRepo: "https://github.com/Emjaay20/abhieze-Website.git"}) {
		t.Fatal("expected github runtime to support blue-green deploy")
	}
	if !supportsBlueGreenDeploy(Application{Runtime: "nodejs"}) {
		t.Fatal("expected nodejs runtime to support blue-green deploy")
	}
	if supportsBlueGreenDeploy(Application{Runtime: "docker"}) {
		t.Fatal("expected multi-service docker runtime to fall back to build-before-up")
	}
	if supportsBlueGreenDeploy(Application{Runtime: "wordpress"}) {
		t.Fatal("expected wordpress workload to use workload provisioner")
	}
}

func TestRenderBlueGreenComposeSharedPoolAndHealthcheck(t *testing.T) {
	app := Application{
		Name:       "abhieze-website",
		Runtime:    "github",
		GithubRepo: "https://github.com/Emjaay20/abhieze-Website.git",
		HealthPath: "/api/health",
	}

	blue := renderBlueGreenCompose(app, "abhieze-website", slotBlue, "/srv/cp", "/srv/projects", "aetherhost.app", 3000, "/api/health")
	green := renderBlueGreenCompose(app, "abhieze-website", slotGreen, "/srv/cp", "/srv/projects", "aetherhost.app", 3000, "/api/health")

	if !strings.Contains(blue, "traefik.http.routers.abhieze-website-app.rule=Host(`abhieze-website.aetherhost.app`)") {
		t.Fatalf("blue compose missing shared router label:\n%s", blue)
	}
	if !strings.Contains(green, "traefik.http.routers.abhieze-website-app.rule=Host(`abhieze-website.aetherhost.app`)") {
		t.Fatalf("green compose missing shared router label:\n%s", green)
	}
	if !strings.Contains(blue, "loadbalancer.healthcheck.path=/api/health") {
		t.Fatalf("blue compose missing traefik healthcheck label:\n%s", blue)
	}
	if !strings.Contains(green, "restart: unless-stopped") {
		t.Fatalf("green compose missing restart policy:\n%s", green)
	}

	noHealth := renderBlueGreenCompose(app, "abhieze-website", slotBlue, "/srv/cp", "/srv/projects", "aetherhost.app", 3000, "")
	if strings.Contains(noHealth, "loadbalancer.healthcheck.path") {
		t.Fatalf("compose should omit traefik healthcheck when healthPath is empty:\n%s", noHealth)
	}
}

func TestTraefikHostRuleWithCustomDomain(t *testing.T) {
	app := Application{
		Name:         "abhieze-website",
		Runtime:      "github",
		GithubRepo:   "https://github.com/Emjaay20/abhieze-Website.git",
		CustomDomain: "abhiezelimited.com",
		HealthPath:   "/api/health",
	}

	compose := renderBlueGreenCompose(app, "abhieze-website", slotBlue, "/srv/cp", "/srv/projects", "aetherhost.app", 3000, "/api/health")
	want := "traefik.http.routers.abhieze-website-app.rule=Host(`abhieze-website.aetherhost.app`) || Host(`abhiezelimited.com`) || Host(`www.abhiezelimited.com`)"
	if !strings.Contains(compose, want) {
		t.Fatalf("expected valid Traefik Host rule %q, got:\n%s", want, compose)
	}
	if strings.Contains(compose, "Host(`abhieze-website.aetherhost.app` ||") {
		t.Fatalf("found malformed nested Host() rule:\n%s", compose)
	}
}
