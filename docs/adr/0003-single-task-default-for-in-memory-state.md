# 0003. One task by default, because the backend keeps its state in memory

Status: accepted.

## Context

The backend is stateless in the HTTP sense but holds its data (simulated devices, readings, generated
insights) in process memory. Two tasks behind a load balancer would each have their own, different data:
a client could list devices from one task and request an insight from another that has never seen that
device. A load balancer cannot fix this without shared state.

## Decision

- `minTasks` and `maxTasks` both default to 1. Application Auto Scaling and a 60% CPU target-tracking
  policy are wired, but the bounds make them inert until someone raises `maxTasks`.
- Raising `maxTasks` above 1 is allowed (the stack is meant to be reusable once state is external), and
  synthesis then prints a warning that every task has separate data.
- No ALB stickiness. It would hide the problem most of the time and break it during scale-in and every
  deployment, which is worse than a clear rule.
- Rolling deployments use 100% minimum healthy and 200% maximum: the new task must be healthy before the old
  one stops. In-memory data is lost at the switch. That is acceptable for simulated data.
- Deployment circuit breaker with rollback is on, so a bad image does not replace a good task.

## Consequences

- Availability is limited to what one task gives: if it fails, requests get 503 from the ALB until ECS
  starts a replacement (possibly in the other AZ) and it passes the health check. The unhealthy-host and
  CPU alarms exist to make that visible; there is no alarm for "zero healthy targets" yet.
- To scale, move the state to a store both tasks share (DynamoDB is the obvious candidate, see README
  "Production") and then raise `maxTasks`. Until then the right way to handle more load is a larger task
  (`-c cpu=1024 -c memoryMiB=2048`), not more tasks.
- CPU and memory (0.5 vCPU, 1 GiB) are a starting point, not a measurement. The backend is a Spring Boot
  service on a JRE 21 image started with `-XX:MaxRAMPercentage=75 -XX:+UseSerialGC` (read from its Dockerfile),
  so at 1 GiB the heap can grow to 768 MiB and the rest of the process must fit in the remainder; at
  512 MiB that would leave a 384 MiB heap and very little headroom. 0.5 vCPU is enough for startup and a small
  request rate on one core's worth of serial GC. Neither number has been load-tested. The memory alarm at 85%
  and Container Insights are there to show whether the guess was right; size down only after looking at them.
- The backend's own per-address rate limit is also per instance and in memory, which is a second reason
  more tasks do not behave like "more of the same".
