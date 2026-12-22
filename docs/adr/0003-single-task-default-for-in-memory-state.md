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
- CPU and memory (0.5 vCPU, 1 GiB) are a starting point sized for a JVM-class service, not a measurement:
  below 1 GiB such a service has very little heap left after the runtime overhead. The memory alarm at 85%
  is there to show whether that guess was right. Container Insights is on for the same reason.
