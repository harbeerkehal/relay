# Relay

Relay monitors HTTP endpoints and sends webhooks when incidents open and recover. Its dashboard links each incident to its deliveries, including the request, receiver response, and retry history. A fresh demo workspace opens with six sample endpoints.

New to the stack? [How Relay works](docs/how-relay-works.md) follows one check from the browser through Go, PostgreSQL, and Redis, then explains the worker crash test.

## Quick start with Docker

From the project folder, with Docker and the Compose plugin installed:

```sh
docker compose up --build --scale worker=2
```

Open [Relay on port 4174](http://127.0.0.1:4174). Select a sample monitor to inspect its checks, or use **Alerts → Create failed example** to open a delivery with a simulated response. That example makes no network request until you retry it. To use a different host port, set `RELAY_PORT` before starting Compose.

Compose starts the Go dashboard and scheduler, PostgreSQL, Redis, and two Go check workers. Only the dashboard port is published, on the host's loopback interface. The PostgreSQL and Redis volumes survive `docker compose down`. Set `RELAY_DEMO=0` before starting with a fresh database to skip the demo records. `RELAY_DB_PASSWORD` configures the local database password at first initialization; use a URL-safe value.

### First Docker run on Windows

Install [WSL 2](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) and [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/). Start Docker Desktop with its WSL 2 engine, then run the Compose command above from PowerShell in this folder. Docker builds the Go binary and starts PostgreSQL and Redis, so you do not need separate Windows installs of those three tools.

### Confirm both workers complete checks

Run `docker compose ps worker` to find the two worker containers. Add a live monitor with a 15-minute interval and wait for its first check. The sample monitors display fixed history and do not use workers.

1. Stop the second worker with `docker stop <second-worker-name>`. Open your live monitor and select **Run check**. Run `docker compose logs --tail 20 worker` and look for `Check completed` from the first container.
2. Start the second worker again, then stop the first. Run another check and confirm a new `Check completed` line from the second container. Start the first worker again when finished.

Relay logs completion after committing the result to PostgreSQL. Each run also adds a row to the monitor's **Recent checks**. A log with `passed=false` means the worker completed its job and the endpoint failed the check.

### Verify that a worker crash does not duplicate results

After building the Docker image, run this from the project folder in PowerShell:

```powershell
powershell -NoProfile -File scripts/verify-worker-failover.ps1
```

The script starts an isolated Compose project, uses a [delayed HTTP test endpoint](https://httpbingo.org/), and kills the first worker after it claims the job. Once the second worker completes it, the script publishes the same job ID again and checks that PostgreSQL still has one check result, one incident, and one outage alert. It removes the temporary containers and volumes afterward. The script verifies that an alert is recorded without sending it to an external receiver.

## Run Go and PostgreSQL without Docker

The Go backend serves the existing dashboard and runs checks, incident detection, and webhook delivery in one process. PostgreSQL stores monitor settings, check history, incidents, and the webhook queue.

1. Install [Go 1.24 or newer](https://go.dev/dl/) and [PostgreSQL](https://www.postgresql.org/download/).
2. Create a database named `relay` using `createdb -U postgres relay` or pgAdmin. Use a PostgreSQL account that can create tables in that database.
3. From this project folder, set your connection URL and run Relay. This example is for a local PostgreSQL instance and PowerShell:

   ```powershell
   $env:DATABASE_URL = 'postgres://postgres:YOUR_PASSWORD@127.0.0.1:5432/relay?sslmode=disable'
   go run ./cmd/relay
   ```

4. Open [http://127.0.0.1:4174](http://127.0.0.1:4174). Use [http://127.0.0.1:4174/healthz](http://127.0.0.1:4174/healthz) to check the database connection.

The Go backend initializes its schema and sample workspace on first startup. Set `RELAY_DEMO=0` before starting with a fresh database to skip the samples. `HOST` and `PORT` change the listening address. The Go backend uses a separate database and does not import or modify the existing SQLite workspace.

Without `REDIS_URL`, Go runs checks in process. To run separate workers against your own Redis instance, set `REDIS_URL` in the web and worker environments and set `RELAY_ROLE=worker` in each worker process before running `go run ./cmd/relay`.

## Architecture

```mermaid
flowchart LR
    Browser --> Web["Go dashboard and scheduler"]
    Web --> DB[("PostgreSQL")]
    Web --> Stream["Redis check stream"]
    Stream --> Worker["Go check workers"]
    Worker --> Endpoint["Monitored endpoints"]
    Worker --> DB
    DB --> Outbox["Go webhook dispatcher"]
    Outbox --> Receiver["Webhook receiver"]
```

The scheduler records due checks in PostgreSQL before publishing them to Redis Streams. A worker takes a 30-second database lease before sending a check. It commits the check result, any incident transition, and the webhook event in the same transaction as removing the job. The lease generation prevents an expired worker from recording a result after another worker has claimed that job.

Workers reclaim abandoned stream messages. The scheduler also republishes incomplete jobs from PostgreSQL after their publish deadline, so losing a Redis message does not lose the scheduled check. A request can still reach the monitored endpoint more than once if a worker stops mid-check. The database records at most one result for a completed job.

The dispatcher reads webhook events from PostgreSQL. Retried webhooks carry the original event ID so receivers can deduplicate them. Without Redis, the Go process runs up to five concurrent checks directly. The dashboard assets in `public/` are embedded in the Go binary in both modes.

## Portfolio demo

1. **Show state changes.** Add a test endpoint you control, set its failure threshold to two, and switch its response from HTTP 200 to 503. Run two checks, then return the endpoint to 200 and run one more check.
2. **Inspect the alert.** Set a webhook destination before creating the outage. Open the incident's **View deliveries** page to show the outage and recovery payloads, HTTP responses, and attempts.
3. **Show job recovery.** Run the Compose stack with two workers and use a test endpoint that responds slowly. Run a check and use `docker compose exec redis redis-cli XPENDING relay:checks check-workers - + 5` to find its consumer. Match the consumer ID to a container in `docker compose logs worker`. Stop that worker while it owns the check and leave the second worker running. After the lease expires, look for the completed check in the monitor history. Restart stopped replicas with `docker compose start worker`.

### Host the public demo

Push the repository to a Git provider connected to Render. In Render, create a **Blueprint** from that repository and review the service and database before applying [`render.yaml`](render.yaml). The blueprint uses its own PostgreSQL database, a Docker web service, and `/healthz` to check the deployment. Render provides the public URL when the service is live. [Render Blueprint setup](https://render.com/docs/infrastructure-as-code)

This deployment is read-only and uses recorded sample data. On **Incidents**, select **View deliveries** on the resolved Payments API row to see the sample outage and recovery. Redis and check workers run in the local Compose stack, which you can use to demonstrate failover. The public demo rejects writes in the Go API as well as hiding editing controls.

The blueprint selects Render's free plans. The web service can spin down when idle, and the free PostgreSQL database expires after 30 days. For a portfolio URL you plan to keep online beyond that, choose a persistent database plan before sharing it. [Render free plan limits](https://render.com/docs/free)

## Run the original Node.js workspace

Requires Node.js 24 or newer. There are no npm dependencies.

```sh
npm start
```

Open the URL printed in your terminal after **Relay listening on**. It usually starts at [http://127.0.0.1:4173](http://127.0.0.1:4173), and tries the next port through 4182 if the default port is busy. Keep the terminal running while you use the dashboard. Add a public HTTP or HTTPS endpoint under **New monitor**. Relay schedules the first check immediately. Overview shows availability and response times, Monitors shows check history and controls, and Incidents shows failures and recoveries.

SQLite stores the workspace in `data/relay.sqlite`. `PORT` changes the listen port. `RELAY_DB` specifies another database file. Set `RELAY_DEMO=0` before opening a fresh database to start without sample records. Seeded rows represent a fixed sample history, and Relay does not send requests to their URLs.

## Filter monitors

Open **Monitors** to search by name or endpoint URL and filter by status, check interval, and source. Click **Last response**, **Interval**, or **Last checked** to sort, and click again to reverse the order. Monitors without a check stay at the end when sorting on response time or last checked.

On **Overview** and **Monitors**, each live monitor has a pencil icon to edit it and a pause or play icon to pause or resume alerts. The icons sit beside the monitor name. Sample monitors are read-only.

## Webhook alerts

Open **Alerts**, add a public HTTPS URL that accepts JSON POSTs, and select **Save webhook**. Select **Send test event** to send a sample payload and then check the delivery log. **Create failed example** adds a simulated failure without making a network request. Open that example and select **Retry delivery** to send its test payload. Relay does not send past incidents or sample monitor events.

From **Incidents**, select **View deliveries** to see the outage and recovery events for that incident, including their delivery status, attempt count, and last result. The incident view includes its full delivery history even after those events leave the recent delivery log.

Click an event in either delivery log to inspect the request JSON and receiver response per attempt. Relay stores the HTTP status, content type, and up to 16 KiB of the text response body. The inspector displays the response as plain text. Deliveries recorded before response capture was added still show their saved JSON and last result.

**Copy JSON** copies the original request body. For a failed delivery, **Retry delivery** queues one more attempt to the currently configured destination. Relay keeps the original event ID and request body and adds the new result to the attempt history.

An incident opens with `monitor.down` and closes with `monitor.recovered`. Webhook events include an event ID, timestamp, monitor name and ID, incident timestamps, and check result. Relay sends the same event ID in the `X-Relay-Delivery` header on every attempt, so receivers can use it to deduplicate retries. The `X-Relay-Event` header identifies the event type.

The queue commits with the incident update. Relay considers HTTP 2xx delivered. Network errors, HTTP 408 and 429, and HTTP 5xx are retried after 15 seconds, 1 minute, 5 minutes, and 15 minutes. Other HTTP responses are recorded as failures. A recovered event waits for its outage event to finish delivery attempts. Changing or disabling the destination cancels queued events. Use a receiver you control that accepts Relay's payload format.

## How checks work

- A single server scans for due monitors once per second. It runs up to five concurrent checks and prevents simultaneous checks for the same monitor. The next interval starts when the current check finishes.
- A check sends a GET and compares the returned HTTP status with the configured value. A network error, six second deadline, or unexpected status counts as a failure. Relay measures latency through receipt of the response headers.
- Relay resolves public IPv4 targets, checks the resolved addresses, and connects to a validated address. Checks use standard ports and record redirect responses without following them.
- Each monitor requires a configurable number of consecutive failed checks to open an incident, from 1 to 10. Existing monitors default to 1. A success clears the failure streak and closes any open incident. Each check and incident change commits in one SQLite transaction.
- **Pause alerts** in the monitor detail keeps health checks and incident history running during maintenance. It cancels queued deliveries for that monitor and suppresses new alerts. Resuming applies to future transitions and does not replay alerts that were skipped. A delivery already in flight can still reach the receiver.
- **Pause checks** stops new checks. An open incident remains visible until a successful check after resuming or a change to the check definition.

## Retention and health

Relay cleans up expired records at startup and about once an hour while it runs.

| Environment variable | Default | Cleanup |
| --- | --- | --- |
| `RELAY_CHECK_RETENTION_DAYS` | 30 days | Deletes older check records. Retains the most recent check per monitor so its last known status remains visible. |
| `RELAY_RESPONSE_RETENTION_DAYS` | 14 days | Removes old webhook response bodies. Retains the response status, attempt history, and original request JSON. |

Set either variable before starting Relay. Both accept whole days from 1 to 3650. Incident records stay in the database. SQLite can reuse freed pages, so cleanup does not necessarily shrink the database file.

Request `/healthz` on the port printed on startup. Relay returns HTTP 200 when it can read the workspace database and, in Redis mode, reach Redis. It returns HTTP 503 if a required dependency is unavailable. This route does not register a monitor, check worker availability, or make requests to monitored endpoints.

Both backends bind to loopback by default and are designed for a single local workspace. The webhook URL is stored in the workspace database, so keep access to the database private. A shared deployment would need authentication, tenant isolation, and multi-process monitoring coordination.
