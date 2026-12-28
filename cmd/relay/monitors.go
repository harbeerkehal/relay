package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type monitor struct {
	ID          int64
	Name        string
	URL         string
	Interval    int
	Expected    int
	Threshold   int
	Paused      bool
	Sample      bool
	Maintenance bool
	Revision    int64
}

type monitorInput struct {
	Name      string `json:"name"`
	URL       string `json:"url"`
	Interval  int    `json:"interval"`
	Expected  int    `json:"expected"`
	Threshold *int   `json:"failure_threshold"`
}

func (input *monitorInput) validate() error {
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 80 || strings.ContainsRune(input.Name, 0) {
		return badRequest("Enter a name of 1 to 80 characters.")
	}
	u, err := endpoint(input.URL, false)
	if err != nil {
		return badRequest("Enter a public HTTP or HTTPS URL on its standard port.")
	}
	input.URL = u.String()
	if len(input.URL) > 2048 {
		return badRequest("Endpoint is too long.")
	}
	switch input.Interval {
	case 30, 60, 300, 900, 3600:
	default:
		return badRequest("Choose a supported check interval.")
	}
	if input.Expected < 100 || input.Expected > 599 {
		return badRequest("Enter an HTTP status code from 100 to 599.")
	}
	if input.Threshold == nil {
		input.Threshold = pointer(1)
	}
	if *input.Threshold < 1 || *input.Threshold > 10 {
		return badRequest("Enter a failure threshold from 1 to 10 checks.")
	}
	return nil
}

const monitorFields = "id, name, url, interval, expected, failure_threshold, paused, sample, maintenance, revision"

type scanner interface{ Scan(...any) error }
type queryRower interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func scanMonitor(row scanner) (monitor, error) {
	var m monitor
	err := row.Scan(&m.ID, &m.Name, &m.URL, &m.Interval, &m.Expected, &m.Threshold, &m.Paused, &m.Sample, &m.Maintenance, &m.Revision)
	return m, err
}

func findMonitor(ctx context.Context, db queryRower, id int64, lock bool) (monitor, error) {
	query := "SELECT " + monitorFields + " FROM monitors WHERE id = $1"
	if lock {
		query += " FOR UPDATE"
	}
	m, err := scanMonitor(db.QueryRowContext(ctx, query, id))
	if errors.Is(err, sql.ErrNoRows) {
		return m, apiError{404, "Monitor not found."}
	}
	return m, err
}

func (a *app) createMonitor(ctx context.Context, input monitorInput) (int64, error) {
	var id int64
	err := a.db.QueryRowContext(ctx, `
        INSERT INTO monitors(name, url, interval, expected, failure_threshold, next_at)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
    `, input.Name, input.URL, input.Interval, input.Expected, *input.Threshold, time.Now().UnixMilli()).Scan(&id)
	return id, err
}

func (a *app) editMonitor(ctx context.Context, id int64, input monitorInput) error {
	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		m, err := findMonitor(ctx, tx, id, true)
		if err != nil {
			return err
		}
		if m.Sample {
			return conflict("Sample monitors are read-only.")
		}
		now := time.Now().UnixMilli()
		changed := m.URL != input.URL || m.Expected != input.Expected
		_, err = tx.ExecContext(ctx, `
            UPDATE monitors SET name=$2, url=$3, interval=$4, expected=$5, failure_threshold=$6, next_at=$7,
                revision = revision + CASE WHEN $8 THEN 1 ELSE 0 END WHERE id=$1
        `, id, input.Name, input.URL, input.Interval, input.Expected, *input.Threshold, now, changed)
		if err != nil || !changed {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM checks WHERE monitor_id=$1", id); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "UPDATE incidents SET closed=$2 WHERE monitor_id=$1 AND closed IS NULL", id, now)
		return err
	})
}

func (a *app) deleteMonitor(ctx context.Context, id int64) error {
	result, err := a.db.ExecContext(ctx, "DELETE FROM monitors WHERE id=$1", id)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err == nil && count == 0 {
		return apiError{404, "Monitor not found."}
	}
	return err
}

func (a *app) changeMonitorState(ctx context.Context, id int64, action string) error {
	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		m, err := findMonitor(ctx, tx, id, true)
		if err != nil {
			return err
		}
		if m.Sample {
			return conflict("Sample monitors are read-only.")
		}
		switch action {
		case "pause", "resume":
			_, err = tx.ExecContext(ctx, "UPDATE monitors SET paused=$2, next_at=$3, revision=revision+1 WHERE id=$1",
				id, action == "pause", time.Now().UnixMilli())
		case "pause-alerts", "resume-alerts":
			paused := action == "pause-alerts"
			if err := lockSettings(ctx, tx); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "UPDATE monitors SET maintenance=$2 WHERE id=$1", id, paused); err != nil {
				return err
			}
			if paused {
				_, err = tx.ExecContext(ctx, `
                    UPDATE webhook_deliveries SET state='cancelled', result='Alerts paused for maintenance'
                    WHERE state='pending' AND incident_id IN (SELECT id FROM incidents WHERE monitor_id=$1)
                `, id)
			}
		}
		return err
	})
}

func (a *app) reserve(id int64) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.active[id] || len(a.active) >= 5 {
		return false
	}
	a.active[id] = true
	return true
}

func (a *app) runCheck(ctx context.Context, m monitor) error {
	defer func() {
		a.mu.Lock()
		delete(a.active, m.ID)
		a.mu.Unlock()
	}()
	result := a.probe(ctx, m)
	now := time.Now().UnixMilli()
	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		current, err := findMonitor(ctx, tx, m.ID, true)
		var problem apiError
		if errors.As(err, &problem) && problem.status == 404 {
			return conflict("The monitor was deleted during the check.")
		}
		if err != nil {
			return err
		}
		if current.Paused || current.Revision != m.Revision {
			return conflict("Monitor settings changed during the check. Run it again.")
		}

		return storeCheck(ctx, tx, current, result, now)
	})
}

func storeCheck(ctx context.Context, tx *sql.Tx, m monitor, result check, now int64) error {
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO checks(monitor_id, at, ok, code, ms, error) VALUES ($1, $2, $3, $4, $5, $6)",
		m.ID, now, result.Error == nil, result.Code, result.MS, result.Error); err != nil {
		return err
	}
	if err := recordTransition(ctx, tx, m, result, now); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "UPDATE monitors SET next_at=$2 WHERE id=$1", m.ID, now+int64(m.Interval)*1000)
	return err
}

type incidentEvent struct {
	ID     int64
	Opened int64
}

func recordTransition(ctx context.Context, tx *sql.Tx, m monitor, result check, now int64) error {
	var row *sql.Row
	event := "monitor.recovered"
	if result.Error == nil {
		row = tx.QueryRowContext(ctx, `
            UPDATE incidents SET closed=$2, recovery_muted=$3
            WHERE monitor_id=$1 AND closed IS NULL RETURNING id, opened
        `, m.ID, now, m.Maintenance)
	} else {
		var failures int
		err := tx.QueryRowContext(ctx, `
            SELECT count(*) FILTER (WHERE NOT ok)
            FROM (SELECT ok FROM checks WHERE monitor_id=$1 ORDER BY at DESC,id DESC LIMIT $2) recent
        `, m.ID, m.Threshold).Scan(&failures)
		if err != nil || failures < m.Threshold {
			return err
		}
		event = "monitor.down"
		row = tx.QueryRowContext(ctx, `
            INSERT INTO incidents(monitor_id, opened, error, down_muted) VALUES ($1, $2, $3, $4)
            ON CONFLICT (monitor_id) WHERE closed IS NULL DO NOTHING RETURNING id, opened
        `, m.ID, now, *result.Error, m.Maintenance)
	}
	var incident incidentEvent
	if err := row.Scan(&incident.ID, &incident.Opened); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}
	if m.Maintenance {
		return nil
	}
	_, err := queueWebhook(ctx, tx, event, now, &m, &incident, &result, false)
	return err
}

func (a *app) schedule(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var checks sync.WaitGroup
	defer checks.Wait()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			due, err := a.dueMonitors(ctx)
			if err != nil {
				if ctx.Err() == nil {
					log.Printf("read due monitors: %v", err)
				}
				continue
			}
			for _, m := range due {
				if !a.reserve(m.ID) {
					continue
				}
				checks.Add(1)
				go func() {
					defer checks.Done()
					if err := a.runCheck(ctx, m); err != nil && ctx.Err() == nil {
						var problem apiError
						if !errors.As(err, &problem) {
							log.Printf("record check for monitor %d: %v", m.ID, err)
						}
					}
				}()
			}
		}
	}
}

func (a *app) dueMonitors(ctx context.Context) ([]monitor, error) {
	rows, err := a.db.QueryContext(ctx, "SELECT "+monitorFields+" FROM monitors WHERE NOT paused AND NOT sample AND next_at<=$1 ORDER BY next_at,id LIMIT 5", time.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var due []monitor
	for rows.Next() {
		m, err := scanMonitor(rows)
		if err != nil {
			return nil, err
		}
		due = append(due, m)
	}
	return due, rows.Err()
}

func (a *app) dashboard(ctx context.Context) (json.RawMessage, error) {
	now := time.Now()
	if a.publicDemo {
		var lastCheck int64
		if err := a.db.QueryRowContext(ctx, "SELECT COALESCE(max(at), 0) FROM checks").Scan(&lastCheck); err != nil {
			return nil, err
		}
		if lastCheck > 0 {
			now = time.UnixMilli(lastCheck).Add(30 * time.Second)
		}
	}
	return readJSON(ctx, a.db, `
        SELECT json_build_object('now', $1::bigint, 'public_demo', $3::boolean, 'monitors', COALESCE((
            SELECT json_agg(m ORDER BY m.id) FROM (
                SELECT m.id, m.name, m.url, m.interval, m.expected, m.failure_threshold, m.paused, m.sample, m.maintenance,
                    c.at AS last_at, c.ok AS last_ok, c.code AS last_code, c.ms AS last_ms, c.error AS last_error,
                    EXISTS(SELECT 1 FROM incidents i WHERE i.monitor_id=m.id AND i.closed IS NULL) AS incident_open
                FROM monitors m
                LEFT JOIN LATERAL (SELECT * FROM checks WHERE monitor_id=m.id ORDER BY at DESC,id DESC LIMIT 1) c ON true
            ) m
        ), '[]'::json), 'checks', COALESCE((
            SELECT json_agg(c ORDER BY c.at,c.id) FROM (
                SELECT id, monitor_id, at, ok, code, ms, error FROM checks WHERE at >= $2
            ) c
        ), '[]'::json), 'incidents', COALESCE((
            SELECT json_agg(i ORDER BY (i.closed IS NULL) DESC,i.opened DESC) FROM (
                SELECT i.*,m.name,m.sample FROM incidents i JOIN monitors m ON m.id=i.monitor_id
                ORDER BY (i.closed IS NULL) DESC,i.opened DESC LIMIT 100
            ) i
        ), '[]'::json))
    `, now.UnixMilli(), now.Add(-7*24*time.Hour).UnixMilli(), a.publicDemo)
}

func seed(ctx context.Context, tx *sql.Tx, now time.Time) error {
	examples := []struct {
		name, host string
		latency    int
	}{
		{"Accounts API", "accounts", 122}, {"Payments API", "payments", 213},
		{"Public Status Page", "status", 88}, {"Search API", "search", 158},
		{"Notifications Worker", "notifications", 176}, {"Staging API", "staging", 105},
	}
	for i, example := range examples {
		var id int64
		at := now.UnixMilli() - int64(i)*4000 - 30000
		if err := tx.QueryRowContext(ctx, `
            INSERT INTO monitors(name,url,interval,expected,paused,sample,next_at)
            VALUES ($1,$2,300,200,$3,true,$4) RETURNING id
        `, example.name, "https://"+example.host+".example.com/health", i == 5, now.UnixMilli()).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
            INSERT INTO checks(monitor_id,at,ok,code,ms,error)
            SELECT $1,$2::bigint - n*300000::bigint,NOT failed,
                CASE WHEN failed AND $3=1 THEN NULL WHEN failed THEN 503 ELSE 200 END,
                CASE WHEN failed AND $3=1 THEN 6000 ELSE $4::integer + round(18*sin(n*.18+$3)+10*cos(n*.59))::integer END,
                CASE WHEN failed AND $3=1 THEN 'Request timed out' WHEN failed THEN 'Expected HTTP 200, got 503' END
            FROM (SELECT n, ($3=4 AND n<=6) OR ($3=1 AND n IN (95,96)) AS failed
                  FROM generate_series(CASE WHEN $3=5 THEN 30 ELSE 0 END, 288) n) samples
        `, id, at, i, example.latency); err != nil {
			return err
		}
		switch i {
		case 1:
			_, err := tx.ExecContext(ctx, "INSERT INTO incidents(monitor_id,opened,closed,error) VALUES ($1,$2,$3,'Request timed out')",
				id, at-96*300000, at-94*300000)
			if err != nil {
				return err
			}
		case 4:
			_, err := tx.ExecContext(ctx, "INSERT INTO incidents(monitor_id,opened,error) VALUES ($1,$2,'Expected HTTP 200, got 503')", id, at-6*300000)
			if err != nil {
				return err
			}
		}
	}
	return nil
}
