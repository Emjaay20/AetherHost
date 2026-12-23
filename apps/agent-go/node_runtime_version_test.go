package main

import (
	"strings"
	"testing"
)

func TestNodeRuntimeVersionSelection(t *testing.T) {
	for _, tc := range []struct {
		value, image string
		invalid      bool
	}{
		{"", "node:18-alpine", false},
		{"22", "node:22-alpine", false},
		{"24", "node:24-alpine", false},
		{"18", "", true},
		{"22-alpine\n    privileged: true", "", true},
	} {
		app := Application{Runtime: "nodejs", EnvVars: map[string]string{"AETHER_NODE_VERSION": tc.value}}
		image, _, err := runtimeSpecForApplication(app)
		if (err != nil) != tc.invalid || image != tc.image {
			t.Fatalf("value %q => image %q, error %v", tc.value, image, err)
		}
		if !tc.invalid {
			compose := renderBlueGreenCompose(app, "demo", slotBlue, "/cp", "/projects", "example.com", 3000, "")
			if !strings.Contains(compose, "image: "+tc.image) {
				t.Fatalf("wrong compose for %q", tc.value)
			}
		}
	}
}

func TestNodeVersionIgnoredForOtherRuntimes(t *testing.T) {
	image, _, err := runtimeSpecForApplication(Application{Runtime: "python", EnvVars: map[string]string{"AETHER_NODE_VERSION": "invalid"}})
	if err != nil || image != "python:3.11-slim" {
		t.Fatalf("unrelated runtime changed: %q %v", image, err)
	}
}
