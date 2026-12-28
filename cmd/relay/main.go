package main

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/redis/go-redis/v9"
)

//go:embed schema.sql
var schema string

type app struct {
	db         *sql.DB
	client     *http.Client
	mu         sync.Mutex
	active     map[int64]bool
	workers    sync.WaitGroup
	queue      *redis.Client
	publicDemo bool
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if err := checkLocalHealth(); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("set DATABASE_URL to the PostgreSQL connection URL")
	}
	checkDays, err := retentionDays("RELAY_CHECK_RETENTION_DAYS", 30)
	if err != nil {
		return err
	}
	responseDays, err := retentionDays("RELAY_RESPONSE_RETENTION_DAYS", 14)
	if err != nil {
		return err
	}
	role := env("RELAY_ROLE", "web")
	if role != "web" && role != "worker" {
		return errors.New("RELAY_ROLE must be web or worker")
	}
	redisURL := os.Getenv("REDIS_URL")
	publicDemo := os.Getenv("RELAY_PUBLIC_DEMO") == "1"
	if publicDemo && (role != "web" || redisURL != "") {
		return errors.New("public demo mode runs only the web service and does not use REDIS_URL")
	}
	if role == "worker" && redisURL == "" {
		return errors.New("set REDIS_URL to run a check worker")
	}

	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return errors.New("invalid PostgreSQL connection URL")
	}
	defer db.Close()
	db.SetMaxOpenConns(12)
	db.SetMaxIdleConns(5)

	setup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := db.PingContext(setup); err != nil {
		return errors.New("could not connect to PostgreSQL; check DATABASE_URL and database availability")
	}
	relay := &app{db: db, client: publicClient(), active: make(map[int64]bool), publicDemo: publicDemo}
	if err := relay.initialize(setup); err != nil {
		return fmt.Errorf("initialize database: %w", err)
	}
	if redisURL != "" {
		relay.queue, err = openQueue(setup, redisURL)
		if err != nil {
			return err
		}
		defer relay.queue.Close()
	}
	cancel()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if role == "worker" {
		relay.workChecks(ctx)
		return nil
	}

	address := net.JoinHostPort(env("HOST", "127.0.0.1"), env("PORT", "4174"))
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	defer listener.Close()

	server := &http.Server{Handler: relay.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	if !relay.publicDemo {
		relay.workers.Add(3)
		go func() {
			defer relay.workers.Done()
			if relay.queue != nil {
				relay.publishChecks(ctx)
			} else {
				relay.schedule(ctx)
			}
		}()
		go func() { defer relay.workers.Done(); relay.dispatch(ctx) }()
		go func() { defer relay.workers.Done(); relay.retain(ctx, checkDays, responseDays) }()
	}

	serve := make(chan error, 1)
	go func() { serve <- server.Serve(listener) }()
	log.Printf("Relay Go listening on http://%s", listener.Addr())
	select {
	case <-ctx.Done():
	case err = <-serve:
	}
	stop()
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShutdown()
	if shutdownErr := server.Shutdown(shutdown); shutdownErr != nil {
		_ = server.Close()
		if err == nil {
			err = shutdownErr
		}
	}
	relay.workers.Wait()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func checkLocalHealth() error {
	client := &http.Client{Timeout: 3 * time.Second}
	port := env("PORT", "4174")
	response, err := client.Get("http://" + net.JoinHostPort("127.0.0.1", port) + "/healthz")
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("health check returned HTTP %d", response.StatusCode)
	}
	return nil
}

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func retentionDays(name string, fallback int) (int, error) {
	raw := env(name, strconv.Itoa(fallback))
	days, err := strconv.Atoi(raw)
	if err != nil || days < 1 || days > 3650 {
		return 0, fmt.Errorf("%s must be a whole number from 1 to 3650", name)
	}
	return days, nil
}

func (a *app) initialize(ctx context.Context) error {
	return inTx(ctx, a.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(61911483)"); err != nil {
			return err
		}
		for _, stmt := range strings.Split(schema, ";") {
			if strings.TrimSpace(stmt) == "" {
				continue
			}
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return err
			}
		}
		var initialized, publicWorkspace bool
		if err := tx.QueryRowContext(ctx, `
			SELECT EXISTS(SELECT 1 FROM relay_metadata WHERE key = 'initialized'),
			       EXISTS(SELECT 1 FROM relay_metadata WHERE key = 'public_demo')
		`).Scan(&initialized, &publicWorkspace); err != nil {
			return err
		}
		if a.publicDemo {
			return initializePublicDemo(ctx, tx, initialized, publicWorkspace)
		}
		if publicWorkspace {
			return errors.New("this database belongs to the public demo; keep RELAY_PUBLIC_DEMO enabled")
		}
		result, err := tx.ExecContext(ctx, "INSERT INTO relay_metadata(key) VALUES ('initialized') ON CONFLICT DO NOTHING")
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil || count == 0 || os.Getenv("RELAY_DEMO") == "0" {
			return err
		}
		return seed(ctx, tx, time.Now())
	})
}

func inTx(ctx context.Context, db *sql.DB, fn func(*sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}
