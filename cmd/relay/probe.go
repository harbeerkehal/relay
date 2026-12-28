package main

import (
	"context"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var blockedAddress = errors.New("target must resolve to a public IPv4 address")
var excludedNetworks = func() []netip.Prefix {
	ranges := []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
		"169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
		"192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
		"203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
	}
	prefixes := make([]netip.Prefix, 0, len(ranges))
	for _, item := range ranges {
		prefixes = append(prefixes, netip.MustParsePrefix(item))
	}
	return prefixes
}()

func endpoint(raw string, webhook bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		strings.Contains(raw, "#") || !strings.Contains(u.Hostname(), ".") {
		return nil, errors.New("enter a public HTTP or HTTPS URL on its standard port, without credentials or a fragment")
	}
	if (u.Port() != "" && !(u.Scheme == "http" && u.Port() == "80") && !(u.Scheme == "https" && u.Port() == "443")) ||
		strings.HasSuffix(strings.TrimRight(strings.ToLower(u.Hostname()), "."), ".localhost") {
		return nil, errors.New("enter a public URL on its standard port")
	}
	if webhook && u.Scheme != "https" {
		return nil, errors.New("webhook destinations must use HTTPS")
	}
	return u, nil
}

func publicAddress(ip netip.Addr) bool {
	if !ip.Is4() || !ip.IsGlobalUnicast() {
		return false
	}
	for _, prefix := range excludedNetworks {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func publicClient() *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	return &http.Client{
		Timeout:       6 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			DisableKeepAlives:      true,
			DisableCompression:     true,
			MaxResponseHeaderBytes: 64 << 10,
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				host, port, err := net.SplitHostPort(address)
				if err != nil {
					return nil, err
				}
				ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
				if err != nil {
					return nil, err
				}
				if len(ips) == 0 {
					return nil, blockedAddress
				}
				for _, ip := range ips {
					if !publicAddress(ip.Unmap()) {
						return nil, blockedAddress
					}
				}
				return dialer.DialContext(ctx, "tcp4", net.JoinHostPort(ips[0].Unmap().String(), port))
			},
		},
	}
}

type check struct {
	Code  *int    `json:"status_code"`
	MS    int64   `json:"response_ms"`
	Error *string `json:"error"`
}

func (a *app) probe(ctx context.Context, m monitor) check {
	started := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.URL, nil)
	if err != nil {
		return check{Error: pointer("Invalid endpoint URL")}
	}
	res, err := a.client.Do(req)
	result := check{MS: time.Since(started).Milliseconds()}
	if err != nil {
		message := requestError(err)
		if errors.Is(err, blockedAddress) {
			message = "Target must resolve to a public IPv4 address"
		}
		result.Error = &message
		return result
	}
	res.Body.Close()
	result.Code = &res.StatusCode
	if res.StatusCode != m.Expected {
		result.Error = pointer("Expected HTTP " + strconv.Itoa(m.Expected) + ", got " + strconv.Itoa(res.StatusCode))
	}
	return result
}

func requestError(err error) string {
	var networkError net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &networkError) && networkError.Timeout()) {
		return "Request timed out"
	}
	return "Could not reach destination"
}

func pointer[T any](value T) *T { return &value }

type responseCapture struct {
	status      *int
	contentType string
	body        *string
	note        *string
}

func captureResponse(res *http.Response) responseCapture {
	status := res.StatusCode
	contentType := strings.ReplaceAll(strings.ToValidUTF8(res.Header.Get("Content-Type"), ""), "\x00", "")
	capture := responseCapture{status: &status, contentType: contentType}
	if encoding := res.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
		capture.note = pointer("Encoded response body was not captured.")
		return capture
	}
	mediaType, _, _ := mime.ParseMediaType(capture.contentType)
	if mediaType != "" && !strings.HasPrefix(mediaType, "text/") && mediaType != "application/json" &&
		mediaType != "application/xml" && mediaType != "application/x-www-form-urlencoded" &&
		!strings.HasSuffix(mediaType, "+json") && !strings.HasSuffix(mediaType, "+xml") {
		capture.note = pointer("Only text response bodies are captured.")
		return capture
	}
	const limit = 16 * 1024
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if len(body) > limit {
		body = body[:limit]
		capture.note = pointer("Showing the first 16 KiB of the response.")
	} else if err != nil {
		capture.note = pointer("The response ended before Relay could finish reading the body.")
	}
	capture.body = pointer(strings.ReplaceAll(strings.ToValidUTF8(string(body), "\uFFFD"), "\x00", "\uFFFD"))
	return capture
}
