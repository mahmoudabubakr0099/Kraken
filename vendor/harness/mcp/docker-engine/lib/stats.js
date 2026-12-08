/**
 * Turn a Docker stats sample into the two numbers the dashboard shows.
 * Memory subtracts page cache so the figure reflects real working set.
 */
export function parseStats(sample) {
  if (!sample) return { cpu: 0, mem: 0, memLimit: 0, sampled: false };

  const cpu = sample.cpu_stats || {};
  const previous = sample.precpu_stats || {};
  const cpuDelta = (cpu.cpu_usage?.total_usage ?? 0) - (previous.cpu_usage?.total_usage ?? 0);
  const systemDelta = (cpu.system_cpu_usage ?? 0) - (previous.system_cpu_usage ?? 0);
  const cpus = cpu.online_cpus || cpu.cpu_usage?.percpu_usage?.length || 1;

  const cpuPercent = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * cpus * 100 : 0;

  const usage = sample.memory_stats?.usage ?? 0;
  const cache = sample.memory_stats?.stats?.cache ?? sample.memory_stats?.stats?.inactive_file ?? 0;

  return {
    cpu: Math.round(cpuPercent * 10) / 10,
    mem: Math.max(0, usage - cache),
    memLimit: sample.memory_stats?.limit ?? 0,
    sampled: true,
  };
}
