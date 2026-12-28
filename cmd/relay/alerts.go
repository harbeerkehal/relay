package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const deliveryFields = "event_id, event, monitor_name, created, attempts, state, result, next_at"

// The settings lock orders outbox writes with changes to the destination.
func lockSettings(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(61911484)")
	return err
}

func destination(ctx context.Context, db queryRower) (string, error) {
	var target string
	err := db.QueryRowContext(ctx, "SELECT url FROM webhook_settings WHERE id=1").Scan(&target)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return target, err
}

func (a *app) setDestination(ctx context.Context, raw *string) error {
	var target string
	if raw != nil {
		if len(*raw) > 2048 {
			return badRequest("Webhook URL is too long.")
		}
		u, err := endpoint(*raw, true)
		if err != nil {
			return badRequest(err.Error())
		}
		target = u.String()
	}
	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		if err := lockSettings(ctx, tx); err != nil {
			return err
		}
		old, err := destination(ctx, tx)
		if err != nil || old == target {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE webhook_deliveries SET state='cancelled', result='Destination changed' WHERE state='pending'"); err != nil {
			return err
		}
		if target == "" {
			_, err = tx.ExecContext(ctx, "DELETE FROM webhook_settings WHERE id=1")
		} else {
			_, err = tx.ExecContext(ctx, "INSERT INTO webhook_settings(id,url) VALUES (1,$1) ON CONFLICT(id) DO UPDATE SET url=excluded.url", target)
		}
		return err
	})
}

type deliveryView struct {
	Host       *string         `json:"host"`
	Incident   json.RawMessage `json:"incident,omitempty"`
	Deliveries json.RawMessage `json:"deliveries"`
}

func (a *app) alertsView(ctx context.Context, id int64) (deliveryView, error) {
	var view deliveryView
	if id == 0 {
		target, err := destination(ctx, a.db)
		if err != nil {
			return view, err
		}
		view.Host = destinationHost(target)
		view.Deliveries, err = readJSON(ctx, a.db, `
            SELECT COALESCE(json_agg(to_jsonb(d) - 'id' ORDER BY id DESC), '[]'::json) FROM (
                SELECT id, `+deliveryFields+` FROM webhook_deliveries ORDER BY id DESC LIMIT 50
            ) d
        `)
		return view, err
	}
	incident, err := readJSON(ctx, a.db, `
        SELECT row_to_json(i) FROM (
            SELECT i.id,i.opened,i.closed,i.down_muted,i.recovery_muted,m.name,m.sample
            FROM incidents i JOIN monitors m ON m.id=i.monitor_id WHERE i.id=$1
        ) i
    `, id)
	if errors.Is(err, sql.ErrNoRows) {
		return view, apiError{404, "Incident not found."}
	}
	if err != nil {
		return view, err
	}
	view.Incident = incident
	view.Deliveries, err = readJSON(ctx, a.db, `
            SELECT COALESCE(json_agg(to_jsonb(d) - 'id' ORDER BY id), '[]'::json) FROM (
            SELECT id, `+deliveryFields+` FROM webhook_deliveries WHERE incident_id=$1 ORDER BY id
        ) d
    `, id)
	return view, err
}

func destinationHost(target string) *string {
	if target == "" {
		return nil
	}
	u, err := url.Parse(target)
	if err != nil {
		return nil
	}
	return pointer(u.Hostname())
}

func deliveryDetails(ctx context.Context, db queryRower, eventID string) (json.RawMessage, error) {
	data, err := readJSON(ctx, db, `
        SELECT (to_jsonb(d) - 'id' - 'incident_id' - 'manual_retry') || jsonb_build_object(
            'responses', COALESCE((
                SELECT jsonb_agg(to_jsonb(wa)-'delivery_id' ORDER BY wa.attempt DESC)
                FROM webhook_attempts wa WHERE wa.delivery_id=d.id
            ), '[]'::jsonb),
            'retry_block', CASE
                WHEN m.maintenance THEN 'Resume alerts for this monitor before retrying.'
                WHEN s.url IS NULL THEN 'Save a webhook destination before retrying.'
            END
        ) FROM webhook_deliveries d
        LEFT JOIN incidents i ON i.id=d.incident_id LEFT JOIN monitors m ON m.id=i.monitor_id
        LEFT JOIN webhook_settings s ON s.id=1 WHERE d.event_id=$1::text::uuid
    `, eventID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "Delivery not found."}
	}
	if err != nil {
		return nil, err
	}
	var out map[string]json.RawMessage
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	target, err := destination(ctx, db)
	if err != nil {
		return nil, err
	}
	host, err := json.Marshal(destinationHost(target))
	if err != nil {
		return nil, err
	}
	out["retry_host"] = host
	return json.Marshal(out)
}

func (a *app) retryDelivery(ctx context.Context, id string) (json.RawMessage, error) {
	var details json.RawMessage
	err := inTx(ctx, a.db, func(tx *sql.Tx) error {
		if err := lockSettings(ctx, tx); err != nil {
			return err
		}
		data, err := deliveryDetails(ctx, tx, id)
		if err != nil {
			return err
		}
		var status struct {
			State string
			Block *string `json:"retry_block"`
		}
		if err := json.Unmarshal(data, &status); err != nil {
			return err
		}
		if status.State != "failed" {
			return conflict("Only failed deliveries can be retried.")
		}
		if status.Block != nil {
			return conflict(*status.Block)
		}
		result, err := tx.ExecContext(ctx, "UPDATE webhook_deliveries SET state='pending', next_at=$2, manual_retry=true WHERE event_id=$1::text::uuid AND state='failed'",
			id, time.Now().UnixMilli())
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if count != 1 {
			return conflict("Delivery is no longer failed.")
		}
		details, err = deliveryDetails(ctx, tx, id)
		return err
	})
	return details, err
}

func newEventID() string {
	var id [16]byte
	rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func eventTime(at int64) string {
	return time.UnixMilli(at).UTC().Format("2006-01-02T15:04:05.000Z")
}

func queueWebhook(ctx context.Context, tx *sql.Tx, event string, now int64, m *monitor, incident *incidentEvent, result *check, example bool) (bool, error) {
	if err := lockSettings(ctx, tx); err != nil {
		return false, err
	}
	if !example {
		target, err := destination(ctx, tx)
		if err != nil || target == "" {
			return false, err
		}
	}
	id := newEventID()
	payload := map[string]any{"id": id, "event": event, "occurred_at": eventTime(now), "monitor": nil, "incident": nil, "check": result}
	var name *string
	var incidentID *int64
	if m != nil {
		name = &m.Name
		payload["monitor"] = map[string]any{"id": m.ID, "name": m.Name, "expected_status": m.Expected}
	}
	if incident != nil {
		incidentID = &incident.ID
		var resolved *string
		if event == "monitor.recovered" {
			resolved = pointer(eventTime(now))
		}
		payload["incident"] = map[string]any{"id": incident.ID, "opened_at": eventTime(incident.Opened), "resolved_at": resolved}
	}
	state := "pending"
	attempts := 0
	var outcome *string
	if example {
		payload["test_mode"] = "manual_retry"
		name, state, attempts, outcome = pointer("Failed test example"), "failed", 1, pointer("Simulated HTTP 503")
	}
	bytes, err := json.Marshal(payload)
	if err != nil {
		return false, err
	}
	var deliveryID int64
	err = tx.QueryRowContext(ctx, `
        INSERT INTO webhook_deliveries(event_id,event,monitor_name,incident_id,payload,created,next_at,state,attempts,result)
        VALUES ($1::text::uuid,$2,$3,$4,$5,$6,$6,$7,$8,$9) RETURNING id
    `, id, event, name, incidentID, string(bytes), now, state, attempts, outcome).Scan(&deliveryID)
	if err != nil {
		return false, err
	}
	if example {
		_, err = tx.ExecContext(ctx, `
            INSERT INTO webhook_attempts(delivery_id,attempt,finished_at,status,note)
            VALUES ($1,1,$2,503,'Simulated HTTP 503. No webhook request was sent.')
        `, deliveryID, now)
	}
	return err == nil, err
}

type deliveryJob struct {
	id                              int64
	eventID, event, payload, target string
	attempts                        int
	manual                          bool
}

func (a *app) claimDelivery(ctx context.Context) (deliveryJob, error) {
	var job deliveryJob
	err := inTx(ctx, a.db, func(tx *sql.Tx) error {
		if err := lockSettings(ctx, tx); err != nil {
			return err
		}
		target, err := destination(ctx, tx)
		if err != nil || target == "" {
			return err
		}
		now := time.Now().UnixMilli()
		job.target = target
		err = tx.QueryRowContext(ctx, `
            WITH due AS (
                SELECT candidate.id FROM webhook_deliveries candidate
                WHERE candidate.state='pending' AND candidate.next_at<=$1
                    AND NOT EXISTS (
                        SELECT 1 FROM webhook_deliveries earlier
                        WHERE earlier.state='pending' AND earlier.incident_id=candidate.incident_id AND earlier.id<candidate.id
                    )
                ORDER BY candidate.next_at,candidate.id LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED
            )
            UPDATE webhook_deliveries d SET attempts=d.attempts+1,next_at=$2 FROM due
            WHERE d.id=due.id RETURNING d.id,d.event_id::text,d.event,d.payload,d.attempts,d.manual_retry
        `, now, now+30000).Scan(&job.id, &job.eventID, &job.event, &job.payload, &job.attempts, &job.manual)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	})
	return job, err
}

func (a *app) dispatch(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			job, err := a.claimDelivery(ctx)
			if err == nil && job.id != 0 {
				err = a.deliver(ctx, job)
			}
			if err != nil && ctx.Err() == nil {
				log.Printf("webhook delivery: %v", err)
			}
		}
	}
}

func (a *app) deliver(ctx context.Context, job deliveryJob) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, job.target, strings.NewReader(job.payload))
	if err != nil {
		return errors.New("invalid stored webhook URL")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Relay-Event", job.event)
	req.Header.Set("X-Relay-Delivery", job.eventID)

	var capture responseCapture
	state := "pending"
	outcome := ""
	res, err := a.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		outcome = requestError(err)
		capture.note = &outcome
	} else {
		capture = captureResponse(res)
		res.Body.Close()
		code := res.StatusCode
		outcome = "HTTP " + strconv.Itoa(code)
		if code >= 200 && code < 300 {
			state = "delivered"
		}
		if (code < 200 || code >= 300) && code < 500 && code != 408 && code != 429 {
			state = "failed"
		}
	}
	delay := [...]int64{15000, 60000, 300000, 900000}
	now := time.Now().UnixMilli()
	next := now
	if state == "pending" {
		if job.manual || job.attempts > len(delay) {
			state = "failed"
		} else {
			next += delay[job.attempts-1]
		}
	}

	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
            INSERT INTO webhook_attempts(delivery_id,attempt,finished_at,status,content_type,body,note)
            VALUES ($1,$2,$3,$4,NULLIF($5,''),$6,$7)
        `, job.id, job.attempts, now, capture.status, capture.contentType, capture.body, capture.note); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
            UPDATE webhook_deliveries SET state=$3,result=$4,next_at=$5 WHERE id=$1 AND attempts=$2 AND state='pending'
        `, job.id, job.attempts, state, outcome, next)
		return err
	})
}
