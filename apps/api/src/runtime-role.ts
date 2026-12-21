/** Standby replicas serve HTTP but must not duplicate periodic work. */
export function isTrafficOnlyReplica(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AETHERHOST_TRAFFIC_ONLY === 'true';
}

export function scheduleOptions(env: NodeJS.ProcessEnv = process.env) {
  const enabled = !isTrafficOnlyReplica(env);
  return { cronJobs: enabled, intervals: enabled, timeouts: enabled };
}
