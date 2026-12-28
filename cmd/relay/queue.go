package main

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	checkStream = "relay:checks"
	checkGroup  = "check-workers"
	checkLease  = 30 * time.Second
	resendDelay = 45 * time.Second
)

type leasedCheck struct {
	id, monitorID, revision, generation int64
}

func openQueue(ctx context.Context, rawURL string) (*redis.Client, error) {
	options, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, errors.New("invalid REDIS_URL")
	}
	client := redis.NewClient(options)
	if err := client.Ping(ctx).Err(); err != nil {
		client.Close()
		return nil, errors.New("could not connect to Redis; check REDIS_URL and Redis availability")
	}
	if err := ensureGroup(ctx, client); err != nil {
		client.Close()
		return nil, err
	}
	return client, nil
}

func ensureGroup(ctx context.Context, client *redis.Client) error {
	err := client.XGroupCreateMkStream(ctx, checkStream, checkGroup, "0").Err()
	if err != nil && strings.HasPrefix(err.Error(), "BUSYGROUP ") {
		return nil
	}
	return err
}

func (a *app) publishChecks(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if err := a.publishDue(ctx); err != nil && ctx.Err() == nil {
			log.Printf("schedule Redis checks: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (a *app) publishDue(ctx context.Context) error {
	now := time.Now().UnixMilli()
	if _, err := a.db.ExecContext(ctx, `
        INSERT INTO check_jobs(monitor_id,revision)
        SELECT m.id,m.revision FROM monitors m
        WHERE NOT paused AND NOT sample AND next_at <= $1
            AND NOT EXISTS (SELECT 1 FROM check_jobs j WHERE j.monitor_id=m.id)
        ORDER BY m.next_at,m.id LIMIT 100
        ON CONFLICT (monitor_id) DO NOTHING
    `, now); err != nil {
		return err
	}

	rows, err := a.db.QueryContext(ctx, `
        SELECT id FROM check_jobs WHERE publish_after <= $1 AND lease_until <= $1 ORDER BY publish_after,id LIMIT 100
    `, now)
	if err != nil {
		return err
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()

	for _, id := range ids {
		if err := a.queue.XAdd(ctx, &redis.XAddArgs{Stream: checkStream, Values: map[string]any{"job_id": strconv.FormatInt(id, 10)}}).Err(); err != nil {
			return err
		}
		// A PostgreSQL row remains publishable after this deadline even if Redis
		// loses its stream, or Relay stops after publishing but before this update.
		if _, err := a.db.ExecContext(ctx, "UPDATE check_jobs SET publish_after=$2 WHERE id=$1 AND publish_after<=$3",
			id, time.Now().Add(resendDelay).UnixMilli(), now); err != nil {
			return err
		}
	}
	return nil
}

func (a *app) queueManualCheck(ctx context.Context, m monitor) error {
	var id, previous int64
	if err := inTx(ctx, a.db, func(tx *sql.Tx) error {
		current, err := findMonitor(ctx, tx, m.ID, true)
		if err != nil {
			return err
		}
		if current.Paused || current.Revision != m.Revision {
			return conflict("Monitor settings changed. Run the check again.")
		}
		if err := tx.QueryRowContext(ctx, "SELECT COALESCE(max(id),0) FROM checks WHERE monitor_id=$1", m.ID).Scan(&previous); err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, `
            INSERT INTO check_jobs(monitor_id,revision) VALUES ($1,$2)
            ON CONFLICT (monitor_id) DO UPDATE SET monitor_id=EXCLUDED.monitor_id RETURNING id
        `, m.ID, m.Revision).Scan(&id)
	}); err != nil {
		return err
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	wait, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	for {
		select {
		case <-wait.Done():
			return apiError{503, "Check queued. It will appear in history when a worker finishes it."}
		case <-ticker.C:
			var pending, completed bool
			err := a.db.QueryRowContext(wait, `
                SELECT EXISTS(SELECT 1 FROM check_jobs WHERE id=$1),
                       EXISTS(SELECT 1 FROM checks WHERE monitor_id=$2 AND id>$3)
            `, id, m.ID, previous).Scan(&pending, &completed)
			if wait.Err() != nil {
				return apiError{503, "Check queued. It will appear in history when a worker finishes it."}
			}
			if err != nil {
				return err
			}
			if completed && !pending {
				return nil
			}
			if !pending {
				return conflict("The queued check was discarded. Run it again.")
			}
		}
	}
}

func (a *app) workChecks(ctx context.Context) {
	consumer := newEventID()
	log.Printf("Relay check worker %s", consumer)
	cursor := "0-0"
	for ctx.Err() == nil {
		messages, next, err := a.queue.XAutoClaim(ctx, &redis.XAutoClaimArgs{
			Stream: checkStream, Group: checkGroup, Consumer: consumer, MinIdle: checkLease, Start: cursor, Count: 5,
		}).Result()
		if err == nil {
			cursor = next
			err = a.consume(ctx, messages)
		}
		if err == nil {
			streams, readErr := a.queue.XReadGroup(ctx, &redis.XReadGroupArgs{
				Group: checkGroup, Consumer: consumer, Streams: []string{checkStream, ">"}, Count: 1, Block: time.Second,
			}).Result()
			if readErr != nil && !errors.Is(readErr, redis.Nil) {
				err = readErr
			}
			for _, stream := range streams {
				if err == nil {
					err = a.consume(ctx, stream.Messages)
				}
			}
		}
		if err != nil && ctx.Err() == nil {
			if strings.HasPrefix(err.Error(), "NOGROUP ") {
				err = ensureGroup(ctx, a.queue)
				cursor = "0-0"
			}
			if err != nil {
				log.Printf("Redis check worker: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}
}

func (a *app) consume(ctx context.Context, messages []redis.XMessage) error {
	for _, message := range messages {
		raw, _ := message.Values["job_id"].(string)
		if id, err := strconv.ParseInt(raw, 10, 64); err == nil && id > 0 {
			if err := a.processQueuedCheck(ctx, id); err != nil {
				return err
			}
		}
		// Only acknowledge after the PostgreSQL transaction commits, or when
		// another worker already owns or finished this job.
		if _, err := a.queue.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
			pipe.XAck(ctx, checkStream, checkGroup, message.ID)
			pipe.XDel(ctx, checkStream, message.ID)
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

func (a *app) processQueuedCheck(ctx context.Context, id int64) error {
	var job leasedCheck
	now := time.Now()
	err := a.db.QueryRowContext(ctx, `
        UPDATE check_jobs SET lease_until=$3,generation=generation+1
        WHERE id=$1 AND lease_until<=$2 RETURNING id,monitor_id,revision,generation
    `, id, now.UnixMilli(), now.Add(checkLease).UnixMilli()).Scan(&job.id, &job.monitorID, &job.revision, &job.generation)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}

	m, err := findMonitor(ctx, a.db, job.monitorID, false)
	var problem apiError
	if errors.As(err, &problem) && problem.status == 404 {
		return nil
	}
	if err != nil {
		return err
	}
	var result *check
	if !m.Paused && !m.Sample && m.Revision == job.revision {
		checked := a.probe(ctx, m)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		result = &checked
	}

	committedCheck := false
	err = inTx(ctx, a.db, func(tx *sql.Tx) error {
		current, err := findMonitor(ctx, tx, job.monitorID, true)
		if errors.As(err, &problem) && problem.status == 404 {
			return nil
		}
		if err != nil {
			return err
		}
		deleted, err := tx.ExecContext(ctx, "DELETE FROM check_jobs WHERE id=$1 AND generation=$2", job.id, job.generation)
		if err != nil {
			return err
		}
		count, err := deleted.RowsAffected()
		if err != nil || count == 0 || result == nil || current.Paused || current.Revision != job.revision {
			return err
		}
		if err := storeCheck(ctx, tx, current, *result, time.Now().UnixMilli()); err != nil {
			return err
		}
		committedCheck = true
		return nil
	})
	if err == nil && committedCheck {
		log.Printf("Check completed job=%d monitor=%d passed=%t", job.id, job.monitorID, result.Error == nil)
	}
	return err
}
