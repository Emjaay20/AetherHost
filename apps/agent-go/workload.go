package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	imagePattern         = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,200}$`)
	healthPathPattern    = regexp.MustCompile(`^/[a-zA-Z0-9._/-]{0,80}$`)
	workerCommandPattern = regexp.MustCompile(`^[A-Za-z0-9_ ./:=@,-]{1,200}$`)
	envKeyPattern        = regexp.MustCompile(`^[A-Z_][A-Z0-9_]{0,63}$`)
	domainPattern        = regexp.MustCompile(`^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$`)
)

func runtimeSpec(runtime string) (string, string) {
	switch runtime {
	case "nodejs":
		return "node:18-alpine", "npm install --no-fund && npm start"
	case "python":
		return "python:3.11-slim", "pip install -r requirements.txt && python main.py"
	case "go":
		return "golang:1.22-alpine", "go build -o app . && ./app"
	case "php":
		return "php:8.2-cli-alpine", "php -S 0.0.0.0:8000 -t public"
	case "rust":
		return "rust:1.80-slim", "cargo build --release && ./target/release/app"
	default:
		return "alpine:latest", "sleep 3600"
	}
}

// runtimeSpecForApplication keeps the legacy default for existing tenants.
// Newer Node versions are explicitly opted into and never interpolated into
// Compose from arbitrary tenant input.
func runtimeSpecForApplication(app Application) (string, string, error) {
	image, command := runtimeSpec(app.Runtime)
	if app.Runtime != "nodejs" {
		return image, command, nil
	}
	switch strings.TrimSpace(app.EnvVars["AETHER_NODE_VERSION"]) {
	case "":
		return image, command, nil
	case "22":
		return "node:22-alpine", command, nil
	case "24":
		return "node:24-alpine", command, nil
	default:
		return "", "", fmt.Errorf("AETHER_NODE_VERSION must be 22 or 24; leave it unset to retain the existing runtime")
	}
}

func isWorkload(app Application) bool {
	return app.Runtime == "wordpress" || strings.TrimSpace(app.DockerImage) != ""
}

func safeAppName(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	dash := false
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			dash = false
			continue
		}
		if !dash && b.Len() > 0 {
			b.WriteByte('-')
			dash = true
		}
	}
	s := strings.Trim(b.String(), "-")
	if len(s) > 40 {
		s = strings.Trim(s[:40], "-")
	}
	if s == "" {
		return "app"
	}
	return s
}

// deploymentDirectory is the only path constructor for tenant workspaces.
// It normalizes the untrusted display name before joining it to deployments,
// ensuring names such as "..", "/tmp/app", or "a/../../b" can never escape
// the agent's project root.
func deploymentDirectory(name string) string {
	return filepath.Join("deployments", safeAppName(name))
}

func isReservedEnv(key string) bool {
	switch key {
	case "DATABASE_URL", "REDIS_URL", "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "AETHERHOST_WORKER_COMMAND":
		return true
	case "MYSQL_URL", "MARIADB_USER", "MARIADB_PASSWORD", "MARIADB_DATABASE", "REDIS_PASSWORD":
		return true
	default:
		return false
	}
}

func validCustomDomain(domain string) bool {
	domain = strings.TrimSpace(domain)
	if domain == "" {
		return true
	}
	if len(domain) > 253 || !domainPattern.MatchString(domain) {
		return false
	}
	baseDomain := os.Getenv("BASE_DOMAIN")
	if baseDomain == "" {
		baseDomain = "localhost"
	}
	return !strings.EqualFold(domain, baseDomain) &&
		!strings.HasSuffix(strings.ToLower(domain), "."+strings.ToLower(baseDomain))
}

type WorkloadPlan struct {
	Compose      string
	AppEnv       string
	WordPressEnv string
	PostgresEnv  string
	MariaDbEnv   string
	RedisEnv     string
	ConfigFiles  map[string]string
	Alias        string
	Containers   []string
	Port         int
	HealthPath   string
}

func buildWorkload(app Application, postgresPass, mariaDbPass, redisPass string) (WorkloadPlan, error) {
	return buildWorkloadWithIdentity(app, safeAppName(app.Name), postgresPass, mariaDbPass, redisPass)
}

// workloadDeploymentName is deliberately based on the immutable application ID,
// not the display name. Display names may be reused, while the deployment name
// controls Compose project names, container names, and persistent volume names.
func workloadDeploymentName(app Application) string {
	// Existing WordPress stacks used the normalized display name as their
	// Compose project. Retaining it preserves their current volume names.
	if app.Runtime == "wordpress" {
		return safeAppName(app.Name)
	}
	if id := safeAppName(app.ID); id != "" && id != "app" {
		return id
	}
	return safeAppName(app.Name)
}

func buildWorkloadWithIdentity(app Application, identity, postgresPass, mariaDbPass, redisPass string) (WorkloadPlan, error) {
	if app.Runtime == "wordpress" {
		return buildWordPressWorkload(app, identity, mariaDbPass, redisPass)
	}
	identity = safeAppName(identity)
	if identity == "" || identity == "app" {
		return WorkloadPlan{}, fmt.Errorf("invalid workload identity")
	}
	image := strings.TrimSpace(app.DockerImage)
	if !imagePattern.MatchString(image) || strings.Contains(image, "..") || strings.Contains(image, "://") {
		return WorkloadPlan{}, fmt.Errorf("invalid image")
	}
	port := app.Port
	if port == 0 {
		port = 3000
	}
	if port < 1 || port > 65535 {
		return WorkloadPlan{}, fmt.Errorf("invalid port")
	}
	healthPath := strings.TrimSpace(app.HealthPath)
	if healthPath == "" {
		healthPath = "/health"
	}
	if !healthPathPattern.MatchString(healthPath) || strings.Contains(healthPath, "..") {
		return WorkloadPlan{}, fmt.Errorf("invalid health path")
	}
	worker := strings.TrimSpace(app.WorkerCommand)
	if worker != "" && !workerCommandPattern.MatchString(worker) {
		return WorkloadPlan{}, fmt.Errorf("invalid worker command")
	}
	if postgresPass == "" || mariaDbPass == "" || redisPass == "" ||
		strings.ContainsAny(postgresPass+mariaDbPass+redisPass, "\r\n") {
		return WorkloadPlan{}, fmt.Errorf("invalid datastore password")
	}
	if !validCustomDomain(app.CustomDomain) {
		return WorkloadPlan{}, fmt.Errorf("invalid custom domain")
	}

	publicName := safeAppName(app.Name)
	apiName := "aetherhost-" + identity + "-api"
	workerName := "aetherhost-" + identity + "-worker"
	pgName := "aetherhost-" + identity + "-postgres"
	mariaDbName := "aetherhost-" + identity + "-mariadb"
	redisName := "aetherhost-" + identity + "-redis"

	var b strings.Builder
	b.WriteString("services:\n")
	writeAPI(&b, apiName, image, identity, publicName, port, app.WithPostgres, app.WithMariaDb, app.WithRedis, pgName, mariaDbName, redisName, app.CustomDomain)
	containers := []string{apiName}
	if worker != "" {
		writeWorker(&b, workerName, image, app.WithPostgres, app.WithMariaDb, app.WithRedis, pgName, mariaDbName, redisName)
		containers = append(containers, workerName)
	}
	if app.WithPostgres {
		writePostgres(&b, pgName)
		containers = append(containers, pgName)
	}
	if app.WithMariaDb {
		writeMariaDb(&b, mariaDbName)
		containers = append(containers, mariaDbName)
	}
	if app.WithRedis {
		writeRedis(&b, redisName)
		containers = append(containers, redisName)
	}
	b.WriteString("\nnetworks:\n")
	b.WriteString("  aetherhost-net:\n    external: true\n")
	b.WriteString("  private:\n")
	if app.WithPostgres || app.WithMariaDb || app.WithRedis {
		b.WriteString("\nvolumes:\n")
		if app.WithPostgres {
			b.WriteString("  pgdata:\n")
		}
		if app.WithMariaDb {
			b.WriteString("  mariadbdata:\n")
		}
		if app.WithRedis {
			b.WriteString("  redisdata:\n")
		}
	}

	appEnv, err := buildAppEnv(app, postgresPass, mariaDbPass, redisPass, pgName, mariaDbName, redisName, worker)
	if err != nil {
		return WorkloadPlan{}, err
	}
	pgEnv := ""
	if app.WithPostgres {
		pgEnv = fmt.Sprintf("POSTGRES_USER=app\nPOSTGRES_PASSWORD=%s\nPOSTGRES_DB=app\n", postgresPass)
	}
	mariaDbEnv := ""
	if app.WithMariaDb {
		mariaDbEnv = fmt.Sprintf("MARIADB_DATABASE=app\nMARIADB_USER=app\nMARIADB_PASSWORD=%s\nMARIADB_RANDOM_ROOT_PASSWORD=1\n", mariaDbPass)
	}
	redisEnv := ""
	if app.WithRedis {
		redisEnv = fmt.Sprintf("REDIS_PASSWORD=%s\n", redisPass)
	}
	return WorkloadPlan{
		Compose:     b.String(),
		AppEnv:      appEnv,
		PostgresEnv: pgEnv,
		MariaDbEnv:  mariaDbEnv,
		RedisEnv:    redisEnv,
		Alias:       apiName,
		Containers:  containers,
		Port:        port,
		HealthPath:  healthPath,
	}, nil
}

func writeAPI(b *strings.Builder, apiName, image, identity, publicName string, port int, withPostgres, withMariaDb, withRedis bool, pgName, mariaDbName, redisName, customDomain string) {
	fmt.Fprintf(b, "  %s:\n", apiName)
	fmt.Fprintf(b, "    image: %s\n", image)
	fmt.Fprintf(b, "    container_name: %s\n", apiName)
	b.WriteString("    env_file:\n      - workload.env\n")
	b.WriteString("    init: true\n")
	b.WriteString("    stop_grace_period: 30s\n")
	b.WriteString("    mem_limit: 512m\n")
	b.WriteString("    pids_limit: 256\n")
	b.WriteString("    restart: unless-stopped\n")
	b.WriteString("    security_opt:\n      - no-new-privileges:true\n")
	b.WriteString("    cap_drop:\n      - ALL\n")
	b.WriteString("    labels:\n")
	b.WriteString("      - \"traefik.enable=true\"\n")
	b.WriteString("      - \"traefik.docker.network=aetherhost-net\"\n")
	baseDomain := osBaseDomain()
	if customDomain != "" {
		fmt.Fprintf(b, "      - \"traefik.http.routers.%s-app.rule=Host(`%s.%s`) || Host(`%s`)\"\n", identity, publicName, baseDomain, customDomain)
	} else {
		fmt.Fprintf(b, "      - \"traefik.http.routers.%s-app.rule=Host(`%s.%s`)\"\n", identity, publicName, baseDomain)
	}
	if shouldUseTLS(baseDomain) {
		fmt.Fprintf(b, "      - \"traefik.http.routers.%s-app.entrypoints=websecure\"\n", identity)
		fmt.Fprintf(b, "      - \"traefik.http.routers.%s-app.tls.certresolver=letsencrypt\"\n", identity)
	}
	fmt.Fprintf(b, "      - \"traefik.http.services.%s-app.loadbalancer.server.port=%d\"\n", identity, port)
	b.WriteString("    networks:\n")
	b.WriteString("      private: {}\n")
	b.WriteString("      aetherhost-net:\n")
	fmt.Fprintf(b, "        aliases:\n          - %s\n", apiName)
	if withPostgres || withMariaDb || withRedis {
		b.WriteString("    depends_on:\n")
		if withPostgres {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", pgName)
		}
		if withMariaDb {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", mariaDbName)
		}
		if withRedis {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", redisName)
		}
	}
}

func osBaseDomain() string {
	baseDomain := os.Getenv("BASE_DOMAIN")
	if baseDomain == "" {
		return "localhost"
	}
	return baseDomain
}

func shouldUseTLS(baseDomain string) bool {
	return baseDomain != "localhost" && baseDomain != "127.0.0.1" && !strings.HasSuffix(baseDomain, ".localhost")
}

func writeWorker(b *strings.Builder, workerName, image string, withPostgres, withMariaDb, withRedis bool, pgName, mariaDbName, redisName string) {
	fmt.Fprintf(b, "  %s:\n", workerName)
	fmt.Fprintf(b, "    image: %s\n", image)
	fmt.Fprintf(b, "    container_name: %s\n", workerName)
	b.WriteString("    env_file:\n      - workload.env\n")
	b.WriteString("    entrypoint: [\"sh\", \"-c\"]\n")
	b.WriteString("    command: ['exec sh -c \"$$AETHERHOST_WORKER_COMMAND\"']\n")
	b.WriteString("    init: true\n")
	b.WriteString("    stop_grace_period: 30s\n")
	b.WriteString("    mem_limit: 512m\n")
	b.WriteString("    pids_limit: 256\n")
	b.WriteString("    restart: unless-stopped\n")
	b.WriteString("    security_opt:\n      - no-new-privileges:true\n")
	b.WriteString("    cap_drop:\n      - ALL\n")
	b.WriteString("    networks:\n")
	b.WriteString("      private: {}\n")
	if withPostgres || withMariaDb || withRedis {
		b.WriteString("    depends_on:\n")
		if withPostgres {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", pgName)
		}
		if withMariaDb {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", mariaDbName)
		}
		if withRedis {
			fmt.Fprintf(b, "      %s:\n        condition: service_healthy\n", redisName)
		}
	}
}

func writePostgres(b *strings.Builder, pgName string) {
	fmt.Fprintf(b, "  %s:\n", pgName)
	b.WriteString("    image: postgres:16-alpine\n")
	fmt.Fprintf(b, "    container_name: %s\n", pgName)
	b.WriteString("    env_file:\n      - postgres.env\n")
	b.WriteString("    volumes:\n      - pgdata:/var/lib/postgresql/data\n")
	b.WriteString("    mem_limit: 256m\n")
	b.WriteString("    pids_limit: 128\n")
	b.WriteString("    restart: unless-stopped\n")
	b.WriteString("    security_opt:\n      - no-new-privileges:true\n")
	b.WriteString("    networks:\n")
	b.WriteString("      private:\n")
	fmt.Fprintf(b, "        aliases:\n          - %s\n", pgName)
	b.WriteString("    healthcheck:\n")
	b.WriteString("      test: [\"CMD-SHELL\", \"pg_isready -U app -d app\"]\n")
	b.WriteString("      interval: 5s\n")
	b.WriteString("      timeout: 3s\n")
	b.WriteString("      retries: 20\n")
}

func writeMariaDb(b *strings.Builder, mariaDbName string) {
	fmt.Fprintf(b, "  %s:\n", mariaDbName)
	b.WriteString("    image: mariadb:11.4\n")
	fmt.Fprintf(b, "    container_name: %s\n", mariaDbName)
	b.WriteString("    env_file:\n      - mariadb.env\n")
	b.WriteString("    volumes:\n      - mariadbdata:/var/lib/mysql\n")
	b.WriteString("    mem_limit: 384m\n")
	b.WriteString("    pids_limit: 128\n")
	b.WriteString("    restart: unless-stopped\n")
	b.WriteString("    security_opt:\n      - no-new-privileges:true\n")
	b.WriteString("    networks:\n")
	b.WriteString("      private:\n")
	fmt.Fprintf(b, "        aliases:\n          - %s\n", mariaDbName)
	b.WriteString("    healthcheck:\n")
	b.WriteString("      test: [\"CMD-SHELL\", \"mariadb-admin ping -h localhost -u \\\"$$MARIADB_USER\\\" -p\\\"$$MARIADB_PASSWORD\\\" --silent\"]\n")
	b.WriteString("      interval: 5s\n")
	b.WriteString("      timeout: 3s\n")
	b.WriteString("      retries: 20\n")
}

func writeRedis(b *strings.Builder, redisName string) {
	fmt.Fprintf(b, "  %s:\n", redisName)
	b.WriteString("    image: redis:7-alpine\n")
	fmt.Fprintf(b, "    container_name: %s\n", redisName)
	b.WriteString("    env_file:\n      - redis.env\n")
	b.WriteString("    command: [\"sh\", \"-c\", \"exec redis-server --appendonly yes --requirepass \\\"$$REDIS_PASSWORD\\\"\"]\n")
	b.WriteString("    volumes:\n      - redisdata:/data\n")
	b.WriteString("    mem_limit: 128m\n")
	b.WriteString("    pids_limit: 128\n")
	b.WriteString("    restart: unless-stopped\n")
	b.WriteString("    security_opt:\n      - no-new-privileges:true\n")
	b.WriteString("    networks:\n")
	b.WriteString("      private:\n")
	fmt.Fprintf(b, "        aliases:\n          - %s\n", redisName)
	b.WriteString("    healthcheck:\n")
	b.WriteString("      test: [\"CMD-SHELL\", \"redis-cli -a \\\"$$REDIS_PASSWORD\\\" ping | grep PONG\"]\n")
	b.WriteString("      interval: 5s\n")
	b.WriteString("      timeout: 3s\n")
	b.WriteString("      retries: 20\n")
}

func buildAppEnv(app Application, postgresPass, mariaDbPass, redisPass, pgName, mariaDbName, redisName, worker string) (string, error) {
	var b strings.Builder
	for key, value := range app.EnvVars {
		if isReservedEnv(key) {
			return "", fmt.Errorf("reserved env %s", key)
		}
		if !envKeyPattern.MatchString(key) {
			return "", fmt.Errorf("invalid env key")
		}
		if len(value) > 500 || strings.ContainsAny(value, "\r\n\x00") {
			return "", fmt.Errorf("invalid env value")
		}
		fmt.Fprintf(&b, "%s=%s\n", key, value)
	}
	if app.WithPostgres {
		fmt.Fprintf(&b, "DATABASE_URL=postgresql://app:%s@%s:5432/app\n", postgresPass, pgName)
	}
	if app.WithMariaDb {
		fmt.Fprintf(&b, "MYSQL_URL=mysql://app:%s@%s:3306/app\n", mariaDbPass, mariaDbName)
	}
	if app.WithRedis {
		fmt.Fprintf(&b, "REDIS_URL=redis://:%s@%s:6379\n", redisPass, redisName)
	}
	if worker != "" {
		fmt.Fprintf(&b, "AETHERHOST_WORKER_COMMAND=%s\n", worker)
	}
	return b.String(), nil
}
