package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

func initializePublicDemo(ctx context.Context, tx *sql.Tx, initialized, publicWorkspace bool) error {
	if initialized && !publicWorkspace {
		return errors.New("public demo mode requires its own fresh PostgreSQL database")
	}
	var privateData bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM monitors WHERE NOT sample)
		    OR EXISTS(SELECT 1 FROM webhook_settings)
		    OR (NOT $1::boolean AND (
		        EXISTS(SELECT 1 FROM monitors) OR EXISTS(SELECT 1 FROM webhook_deliveries)
		    ))
	`, publicWorkspace).Scan(&privateData); err != nil {
		return err
	}
	if privateData {
		return errors.New("public demo database contains workspace data; use a fresh PostgreSQL database")
	}
	if publicWorkspace {
		return nil
	}
	if err := seed(ctx, tx, time.Now()); err != nil {
		return err
	}
	if err := seedDemoDeliveries(ctx, tx); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO relay_metadata(key) VALUES ('initialized'), ('public_demo')")
	return err
}

type demoDelivery struct {
	event string
	at    int64
	check check
}

func seedDemoDeliveries(ctx context.Context, tx *sql.Tx) error {
	var id, monitorID, opened, closed int64
	var monitorName string
	if err := tx.QueryRowContext(ctx, `
		SELECT i.id,i.monitor_id,i.opened,i.closed,m.name FROM incidents i
		JOIN monitors m ON m.id=i.monitor_id WHERE i.closed IS NOT NULL ORDER BY i.closed DESC LIMIT 1
	`).Scan(&id, &monitorID, &opened, &closed, &monitorName); err != nil {
		return err
	}

	events := []demoDelivery{
		{event: "monitor.down", at: opened, check: check{MS: 6000, Error: pointer("Request timed out")}},
		{event: "monitor.recovered", at: closed, check: check{Code: pointer(200), MS: 219}},
	}
	for _, item := range events {
		eventID := newEventID()
		var resolved *string
		if item.event == "monitor.recovered" {
			resolved = pointer(eventTime(closed))
		}
		payload, err := json.Marshal(map[string]any{
			"id": eventID, "event": item.event, "occurred_at": eventTime(item.at),
			"monitor":  map[string]any{"id": monitorID, "name": monitorName, "expected_status": 200},
			"incident": map[string]any{"id": id, "opened_at": eventTime(opened), "resolved_at": resolved},
			"check":    item.check,
		})
		if err != nil {
			return err
		}
		var deliveryID int64
		if err := tx.QueryRowContext(ctx, `
			INSERT INTO webhook_deliveries(event_id,event,monitor_name,incident_id,payload,created,next_at,state,attempts,result)
			VALUES ($1::text::uuid,$2,$3,$4,$5,$6,$6,'delivered',1,'HTTP 200') RETURNING id
		`, eventID, item.event, monitorName, id, string(payload), item.at).Scan(&deliveryID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO webhook_attempts(delivery_id,attempt,finished_at,status,content_type,body,note)
			VALUES ($1,1,$2,200,'application/json','{"accepted":true}','Sample response for this demo.')
		`, deliveryID, item.at+200); err != nil {
			return err
		}
	}
	return nil
}
