package main

import (
	"context"
	"log"
	"time"
)

func (a *app) retain(ctx context.Context, checkDays, responseDays int) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		now := time.Now()
		if err := a.prune(ctx, now.AddDate(0, 0, -checkDays).UnixMilli(), now.AddDate(0, 0, -responseDays).UnixMilli()); err != nil && ctx.Err() == nil {
			log.Printf("retention cleanup: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (a *app) prune(ctx context.Context, checksBefore, responsesBefore int64) error {
	for {
		checks, err := a.db.ExecContext(ctx, `
            DELETE FROM checks WHERE id IN (
                SELECT c.id FROM checks c WHERE c.at < $1 AND c.id <> (
                    SELECT latest.id FROM checks latest WHERE latest.monitor_id=c.monitor_id ORDER BY latest.at DESC,latest.id DESC LIMIT 1
                )
                ORDER BY c.at,c.id LIMIT 1000
            )
        `, checksBefore)
		if err != nil {
			return err
		}
		responses, err := a.db.ExecContext(ctx, `
            UPDATE webhook_attempts SET body=NULL,note='Response body expired under the retention policy.'
            WHERE (delivery_id,attempt) IN (
                SELECT delivery_id,attempt FROM webhook_attempts
                WHERE body IS NOT NULL AND finished_at < $1
                ORDER BY finished_at,delivery_id,attempt LIMIT 1000
            )
        `, responsesBefore)
		if err != nil {
			return err
		}
		checkCount, err := checks.RowsAffected()
		if err != nil {
			return err
		}
		responseCount, err := responses.RowsAffected()
		if err != nil {
			return err
		}
		if checkCount < 1000 && responseCount < 1000 {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}
