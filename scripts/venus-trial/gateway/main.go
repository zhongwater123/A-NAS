// Command gateway holds the one trial administrator's model credential.
// Separate Unix sockets keep Settings out of the planning containers.
package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/assistantkey"
	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

const origin = "https://api.deepseek.com"

type vault struct {
	mu        sync.Mutex
	path      string
	box       cipher.AEAD
	key       string
	check     string
	transport http.RoundTripper
}

func openVault(path string, wrapping []byte, rt http.RoundTripper) (*vault, error) {
	if len(wrapping) != 32 {
		return nil, errors.New("need an independent 32-byte wrapping key")
	}
	block, err := aes.NewCipher(wrapping)
	if err != nil {
		return nil, err
	}
	box, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	v := &vault{box: box, path: path, transport: rt}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return v, nil
	}
	if err != nil {
		return nil, err
	}
	raw, err := box.Open(nil, nil, b, []byte(origin))
	if err != nil {
		return nil, errors.New("cannot open trial credential")
	}
	v.key = string(raw)
	clear(raw)
	return v, nil
}

func (v *vault) probe(ctx context.Context, key string) string {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/v1/models", nil)
	if err != nil {
		return assistantkey.Unverified
	}
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := v.transport.RoundTrip(req)
	if err != nil {
		return assistantkey.Unverified
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	return assistantkey.CheckOf(resp.StatusCode)
}

// A rejected replacement must leave the active credential untouched.
func (v *vault) update(ctx context.Context, method, key string) (assistantkey.State, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	state := func() assistantkey.State {
		if v.key == "" {
			return assistantkey.State{Gateway: assistantkey.Stopped}
		}
		return assistantkey.State{Configured: true, Gateway: assistantkey.Running, Check: v.check}
	}
	switch method {
	case http.MethodDelete:
		if err := os.Remove(v.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return state(), err
		}
		v.key, v.check = "", ""
		return state(), atomicfile.SyncDir(filepath.Dir(v.path))
	case http.MethodPut:
		if !assistantkey.ValidKey(key) {
			return state(), errors.New("invalid credential")
		}
		result := v.probe(ctx, key)
		if result == assistantkey.Refused {
			old := state()
			old.Check = result
			return old, nil
		}
		sealed := v.box.Seal(nil, nil, []byte(key), []byte(origin)) //nolint:gosec // G407: NewGCMWithRandomNonce requires an empty nonce and generates its own.
		if err := atomicfile.Write(v.path, sealed, 0600); err != nil {
			return state(), err
		}
		v.key, v.check = key, result
	case http.MethodGet, http.MethodPost:
		if v.key != "" && (method == http.MethodPost || v.check == "") {
			v.check = v.probe(ctx, v.key)
		}
	default:
		return state(), errors.New("invalid method")
	}
	return state(), nil
}

func (v *vault) settings(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/key" {
		http.NotFound(w, r)
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, assistantkey.MaxKeyBytes))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	state, err := v.update(r.Context(), r.Method, string(raw))
	clear(raw)
	if err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(state)
}

// Planning can send plain chat text, tool calls with null content, or
// structured text blocks. Reject image, audio and file parts before transport.
func textPlan(raw []byte) bool {
	var req struct {
		Model    string `json:"model"`
		Messages []struct {
			Content any `json:"content"`
		} `json:"messages"`
	}
	if json.Unmarshal(raw, &req) != nil || req.Model != "deepseek-flash" || len(req.Messages) == 0 {
		return false
	}
	valid := func(text string) bool {
		return !strings.Contains(strings.ToLower(text), "data:image/")
	}
	for _, message := range req.Messages {
		switch c := message.Content.(type) {
		case nil:
		case string:
			if !valid(c) {
				return false
			}
		case []any:
			for _, part := range c {
				block, ok := part.(map[string]any)
				text, isText := block["text"].(string)
				if !ok || block["type"] != "text" || !isText || !valid(text) {
					return false
				}
			}
		default:
			return false
		}
	}
	return true
}

func (v *vault) model(w http.ResponseWriter, r *http.Request) {
	if (r.Method != http.MethodGet || r.URL.Path != "/v1/models") && (r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions") {
		http.NotFound(w, r)
		return
	}
	v.mu.Lock()
	key := v.key
	v.mu.Unlock()
	if key == "" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	// Only text requests to the configured planning model. No generic proxy,
	// upstream URL override, file APIs or forwarding of caller headers.
	if r.Method == http.MethodPost {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
		if err != nil || !textPlan(raw) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		r.ContentLength = int64(len(raw))
	}
	proxy := httputil.ReverseProxy{
		Transport: v.transport,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL = &url.URL{Scheme: "https", Host: "api.deepseek.com", Path: r.URL.Path}
			p.Out.Host = p.Out.URL.Host
			p.Out.Header = make(http.Header)
			p.Out.Trailer = nil
			p.Out.Header.Set("Content-Type", "application/json")
			p.Out.Header.Set("Accept", r.Header.Get("Accept"))
			p.Out.Header.Set("Authorization", "Bearer "+key)
			p.Out.Header.Set("User-Agent", "a-nas-assistant-gateway")
		},
		ModifyResponse: func(res *http.Response) error {
			log.Printf("model status=%d", res.StatusCode)
			if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
				v.mu.Lock()
				if v.key == key {
					v.check = assistantkey.Refused
				}
				v.mu.Unlock()
			}
			if res.StatusCode < 200 || res.StatusCode >= 300 {
				_ = res.Body.Close()
				res.Body = http.NoBody
				res.Header = make(http.Header)
				res.ContentLength = 0
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadGateway) },
	}
	proxy.ServeHTTP(w, r.WithContext(ctx))
}

func listen(path string, serve http.HandlerFunc) error {
	if st, err := os.Lstat(path); err == nil && st.Mode()&os.ModeSocket != 0 {
		if err = os.Remove(path); err != nil {
			return err
		}
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()
	if err = os.Chmod(path, 0600); err != nil {
		return err
	}
	s := http.Server{Handler: serve, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 310 * time.Second, IdleTimeout: 60 * time.Second}
	return s.Serve(listener)
}

func run() error {
	b, err := os.ReadFile("/run/wrapping")
	if err != nil {
		return err
	}
	rt := &http.Transport{DialContext: (&net.Dialer{Timeout: 8 * time.Second}).DialContext, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 150 * time.Second, IdleConnTimeout: 90 * time.Second}
	v, err := openVault("/vault/deepseek.enc", b, rt)
	clear(b)
	if err != nil {
		return fmt.Errorf("vault: %w", err)
	}
	result := make(chan error, 2)
	go func() { result <- listen("/settings/key.sock", v.settings) }()
	go func() { result <- listen("/model/model.sock", v.model) }()
	return <-result
}
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
