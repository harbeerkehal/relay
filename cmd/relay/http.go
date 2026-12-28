package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	dashboard "relay/public"
)

type apiError struct {
	status  int
	message string
}

func (e apiError) Error() string         { return e.message }
func badRequest(message string) apiError { return apiError{400, message} }
func conflict(message string) apiError   { return apiError{409, message} }

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func readJSON(ctx context.Context, db queryRower, query string, args ...any) (json.RawMessage, error) {
	var bytes []byte
	err := db.QueryRowContext(ctx, query, args...).Scan(&bytes)
	return json.RawMessage(bytes), err
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dest any) error {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		return apiError{415, "Use application/json for this request."}
	}
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dest); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return apiError{413, "Request is too large."}
		}
		return badRequest("Enter a valid JSON request.")
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return badRequest("Enter one JSON value.")
	}
	return nil
}

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	files := []struct{ path, name, contentType string }{
		{"/{$}", "index.html", "text/html; charset=utf-8"},
		{"/app.js", "app.js", "text/javascript; charset=utf-8"},
		{"/styles.css", "styles.css", "text/css; charset=utf-8"},
	}
	for _, file := range files {
		mux.HandleFunc("GET "+file.path, func(w http.ResponseWriter, r *http.Request) {
			body, err := fs.ReadFile(dashboard.FS, file.name)
			if err != nil {
				http.Error(w, "Dashboard asset unavailable.", 500)
				return
			}
			w.Header().Set("Content-Type", file.contentType)
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeContent(w, r, file.name, time.Time{}, strings.NewReader(string(body)))
		})
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		var readable bool
		err := a.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM monitors)").Scan(&readable)
		if err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "database": "unavailable"})
			return
		}
		status := map[string]string{"status": "ok", "database": "readable"}
		if a.queue != nil {
			if err := a.queue.Ping(ctx).Err(); err != nil {
				status["status"] = "unavailable"
				status["redis"] = "unavailable"
				writeJSON(w, 503, status)
				return
			}
			status["redis"] = "reachable"
		}
		writeJSON(w, 200, status)
	})

	mux.HandleFunc("GET /api/dashboard", handle(func(w http.ResponseWriter, r *http.Request) error {
		data, err := a.dashboard(r.Context())
		if err == nil {
			writeJSON(w, 200, data)
		}
		return err
	}))
	mux.HandleFunc("POST /api/monitors", handle(func(w http.ResponseWriter, r *http.Request) error {
		input, err := readMonitorInput(w, r)
		if err != nil {
			return err
		}
		id, err := a.createMonitor(r.Context(), input)
		if err == nil {
			writeJSON(w, 201, map[string]int64{"id": id})
		}
		return err
	}))
	mux.HandleFunc("PATCH /api/monitors/{id}", handle(func(w http.ResponseWriter, r *http.Request) error {
		id, err := parseID(r.PathValue("id"))
		if err != nil {
			return err
		}
		input, err := readMonitorInput(w, r)
		if err != nil {
			return err
		}
		if err := a.editMonitor(r.Context(), id, input); err != nil {
			return err
		}
		writeJSON(w, 200, map[string]int64{"id": id})
		return nil
	}))
	mux.HandleFunc("DELETE /api/monitors/{id}", handle(func(w http.ResponseWriter, r *http.Request) error {
		id, err := parseID(r.PathValue("id"))
		if err != nil {
			return err
		}
		if err := a.deleteMonitor(r.Context(), id); err != nil {
			return err
		}
		writeJSON(w, 200, map[string]bool{"deleted": true})
		return nil
	}))
	mux.HandleFunc("POST /api/monitors/{id}/{action}", handle(a.monitorAction))
	mux.HandleFunc("GET /api/alerts", handle(a.getAlerts))
	mux.HandleFunc("PUT /api/alerts", handle(a.updateDestination))
	mux.HandleFunc("POST /api/alerts/test", handle(a.webhookExample(false)))
	mux.HandleFunc("POST /api/alerts/failed-example", handle(a.webhookExample(true)))
	mux.HandleFunc("GET /api/alerts/deliveries/{event}", handle(a.getDelivery))
	mux.HandleFunc("POST /api/alerts/deliveries/{event}/retry", handle(a.retryWebhook))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if a.publicDemo {
				writeJSON(w, 403, map[string]string{"error": "This public demo is read-only."})
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api/") &&
				(r.Header.Get("X-Relay-Client") != "dashboard" || r.Header.Get("Sec-Fetch-Site") == "cross-site") {
				writeJSON(w, 403, map[string]string{"error": "Request must come from the dashboard."})
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func handle(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		err := fn(w, r)
		if err == nil {
			return
		}
		var problem apiError
		if !errors.As(err, &problem) {
			log.Printf("%s: %v", r.Method, err)
			problem = apiError{500, "An unexpected error occurred."}
		}
		writeJSON(w, problem.status, map[string]string{"error": problem.message})
	}
}

func parseID(raw string) (int64, error) {
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 || id > 9007199254740991 {
		return 0, badRequest("Invalid ID.")
	}
	return id, nil
}

func readMonitorInput(w http.ResponseWriter, r *http.Request) (monitorInput, error) {
	var input monitorInput
	if err := decodeJSON(w, r, &input); err != nil {
		return input, err
	}
	if err := input.validate(); err != nil {
		return input, err
	}
	return input, nil
}

func (a *app) monitorAction(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		return err
	}
	switch action := r.PathValue("action"); action {
	case "check":
		m, err := findMonitor(ctx, a.db, id, false)
		if err != nil {
			return err
		}
		if m.Sample {
			return conflict("Sample monitors are read-only.")
		}
		if m.Paused {
			return conflict("Resume this monitor before running a check.")
		}
		if a.queue != nil {
			if err := a.queueManualCheck(ctx, m); err != nil {
				return err
			}
			break
		}
		if !a.reserve(id) {
			return conflict("A check could not start. Try again in a moment.")
		}
		if err := a.runCheck(ctx, m); err != nil {
			return err
		}
	case "pause", "resume", "pause-alerts", "resume-alerts":
		if err := a.changeMonitorState(ctx, id, action); err != nil {
			return err
		}
	default:
		return apiError{404, "Page not found."}
	}
	writeJSON(w, 200, map[string]int64{"id": id})
	return nil
}

func (a *app) getAlerts(w http.ResponseWriter, r *http.Request) error {
	var id int64
	if r.URL.Query().Has("incident") {
		var err error
		id, err = parseID(r.URL.Query().Get("incident"))
		if err != nil {
			return err
		}
	}
	view, err := a.alertsView(r.Context(), id)
	if err == nil {
		writeJSON(w, 200, view)
	}
	return err
}

func (a *app) updateDestination(w http.ResponseWriter, r *http.Request) error {
	var input map[string]json.RawMessage
	if err := decodeJSON(w, r, &input); err != nil {
		return err
	}
	raw, ok := input["url"]
	if !ok {
		return badRequest("Enter a public HTTPS URL.")
	}
	var target *string
	if err := json.Unmarshal(raw, &target); err != nil {
		return badRequest("Enter a public HTTPS URL.")
	}
	if err := a.setDestination(r.Context(), target); err != nil {
		return err
	}
	return a.getAlerts(w, r)
}

func (a *app) webhookExample(example bool) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		ctx := r.Context()
		err := inTx(ctx, a.db, func(tx *sql.Tx) error {
			queued, err := queueWebhook(ctx, tx, "webhook.test", time.Now().UnixMilli(), nil, nil, nil, example)
			if err == nil && !queued {
				return conflict("Save a webhook destination first.")
			}
			return err
		})
		if err != nil {
			return err
		}
		view, err := a.alertsView(ctx, 0)
		if err != nil {
			return err
		}
		status := http.StatusAccepted
		if example {
			status = http.StatusCreated
		}
		writeJSON(w, status, view)
		return nil
	}
}

var validEvent = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

func (a *app) getDelivery(w http.ResponseWriter, r *http.Request) error {
	event := r.PathValue("event")
	if !validEvent.MatchString(event) {
		return apiError{404, "Delivery not found."}
	}
	data, err := deliveryDetails(r.Context(), a.db, event)
	if err == nil {
		writeJSON(w, 200, data)
	}
	return err
}

func (a *app) retryWebhook(w http.ResponseWriter, r *http.Request) error {
	event := r.PathValue("event")
	if !validEvent.MatchString(event) {
		return apiError{404, "Delivery not found."}
	}
	data, err := a.retryDelivery(r.Context(), event)
	if err == nil {
		writeJSON(w, 202, data)
	}
	return err
}
