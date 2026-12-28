# How Relay works

Relay uses Docker to run the application and its dependencies. Go contains the application logic. PostgreSQL stores the durable workspace records. Redis lets multiple Go workers receive check jobs independently.

## From the terminal to the dashboard

`docker compose up -d --build --scale worker=2` reads `compose.yaml`. The Dockerfile builds a Go executable with the dashboard files embedded, then packages that executable into an image. An **image** is the reusable package. A **container** is a running instance of that package. Relay uses the same image for the web service and both workers. `RELAY_ROLE=worker` tells a worker container to process check jobs instead of serving web requests.

Docker starts five containers in the local stack:

| Container | What it does |
| --- | --- |
| `web` | Serves the dashboard and API, schedules checks, and delivers webhook alerts. |
| `worker-1` and `worker-2` | Pull jobs from Redis, request the monitored endpoints, and save the results. |
| `db` | Runs PostgreSQL and saves monitors, check results, incidents, and webhook attempts. |
| `redis` | Runs the Redis stream that workers use to receive jobs. |

The browser reaches the web container through port 4174. Inside the Docker network, containers reach PostgreSQL at `db` and Redis at `redis`. Those two services have no published host port in the Compose file. Docker volumes hold their data outside individual containers, so rebuilding the web image or replacing a container does not erase check history. `docker compose down` keeps those volumes. Adding `--volumes` removes them.

## Follow one check

```mermaid
sequenceDiagram
    participant U as Dashboard
    participant G as Go web service
    participant P as PostgreSQL
    participant R as Redis
    participant W as Go worker
    participant E as Monitored endpoint

    opt Manual check
        U->>G: Run check
    end
    Note over G: Scheduled checks can also start here
    G->>P: Record a durable job
    G->>R: Publish the job ID
    R->>W: Deliver the job to one worker
    W->>P: Claim a timed lease
    W->>E: Send the HTTP request
    E-->>W: Return a response
    W->>P: Commit result, incident change, and any alert
    W->>R: Acknowledge the job
    U->>G: Refresh the monitor
    G->>P: Read its latest result
    G-->>U: Show status and latency
```

PostgreSQL creates a durable job before the web service puts its ID in Redis. A **Redis stream** is an ordered list of messages. Both workers join the same consumer group, so Redis can give the next message to either worker. A worker also acquires a timed **lease** in PostgreSQL. The lease tells Relay which attempt may save the result.

The worker makes an HTTP request, compares the response status to the monitor's expected status, and stores the latency and outcome. Relay counts consecutive failures before opening an incident. The next passing check resolves an open incident. The result, incident change, and webhook event commit together in one PostgreSQL transaction. Either all of those changes are saved or all of them are rolled back. The worker acknowledges the Redis message after the transaction commits.

## Follow one alert

An incident transition creates an event in a PostgreSQL table called the **outbox**. The web service's dispatcher reads the outbox and posts the event JSON to the configured webhook destination. The delivery log records the response and retry attempts. During maintenance, checks and incident records continue, but new webhook events are suppressed.

Retrying a webhook sends the same event ID. A receiver can use that ID to recognize a repeated delivery. This matters if the receiver accepts a request but the connection breaks before Relay sees its response.

## What the failover test proved

1. Worker 1 claimed the check and was killed before storing the result. The Redis message was still pending, and PostgreSQL had the job with a timed lease.
2. After the lease expired, worker 2 reclaimed the same job. It stored the failed check, opened one incident, and created one outage alert.
3. The test published that same job ID to Redis again. PostgreSQL no longer had a pending job with that ID. The replay was acknowledged without adding another result or alert.

A worker can repeat the actual HTTP request after a crash. The check is safe to retry, and the database commit protects the recorded result from duplication. The test verified one queued alert, without sending it to a real receiver.

## What the hosted portfolio demo runs

The public deployment runs the Go web service and a separate PostgreSQL database. It serves a fixed example workspace with two sample webhook deliveries for a resolved incident. Visitors can filter monitors, inspect check results, follow the incident links, and view request and response details. The public API rejects writes, and the demo does not run checks or send webhooks. The local Compose stack is where you can create monitors, change webhook settings, and reproduce Redis worker failover.
