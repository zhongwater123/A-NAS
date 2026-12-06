package httpapi_test

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/api"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
)

// contractTool names the environment variable that holds the path of
// Schemathesis, which `make test` installs and names. Without it the test
// below is skipped, and TestMain compares less.
const contractTool = "ANAS_CONTRACT_TOOL"

// findingsList names the answers that leave the contract and are known.
const findingsList = "testdata/contract-findings.txt"

// automaticRan is set once the tool has asked every operation it is sent to:
// the successes it got are then among those TestMain counts.
var automaticRan atomic.Bool

// unasked are the parts of the contract the tool is not sent to, and why.
var unasked = []struct{ prefix, why string }{
	{"/api/v1/setup", "the test enables the administrator itself, once"},
	{"/api/v1/session", "signing out or a new password would end the tool's session"},
	{"/api/v1/users", "removing or disabling the administrator would end the tool's session"},
	{"/api/v1/assistant", "the assistant needs its runtime and a model's key"},
	{"/api/v1/assistant-key", "the assistant needs its runtime and a model's key"},
	{"/api/v1/web-search", "a search asks engines on the internet"},
}

// unaskedPaths matches the paths of unasked: the tool is told to leave them
// out, and the test that it did.
var unaskedPaths = func() *regexp.Regexp {
	var prefixes []string
	for _, part := range unasked {
		prefixes = append(prefixes, regexp.QuoteMeta(part.prefix))
	}
	return regexp.MustCompile("^(" + strings.Join(prefixes, "|") + ")(/|$)")
}()

// unaskable are operations the tool is sent to and cannot make a request
// for, and why.
var unaskable = map[string]string{
	"PATCH /api/v1/uploads/{transferId}":      "its body is application/offset+octet-stream, which the tool has no way to write",
	"PATCH /api/v1/photos/uploads/{uploadId}": "its body is application/offset+octet-stream, which the tool has no way to write",
}

// maxAnswer is the longest body the proxy holds to check; a longer one, and a
// stream of events, passes unchecked.
const maxAnswer = 16 << 20

// A tool asks the Product Service what the contract allows, operation by
// operation, and every answer has to keep to the contract. Schemathesis makes
// the requests from the contract; they pass through a proxy in this test,
// where openapitest.Response, the check openapitest.Check makes for the tests
// of this package, judges each answer and records the successes. So an
// operation counts as checked (uncheckedList) whether a test here or the tool
// got a successful answer of it, by one rule.
//
// The Product Service is the real binary with the fake host
// (ANAS_HOSTSTATE_MODE=fake), as the preview stack of the fake-preview skill:
// nothing of the machine it runs on is changed. Only the phase of the tool
// that takes its requests from the contract's limits runs, with one worker
// and a fixed seed, so that every run asks the same and gets the same
// successes (docs/development/api-contract.md, 服务端的契约测试).
func TestTheProductServiceKeepsToTheContractForWhatAToolAsks(t *testing.T) {
	tool := os.Getenv(contractTool)
	if tool == "" {
		t.Skipf("set %s to Schemathesis; make test does", contractTool)
	}
	product := startProductService(t)
	cookie, token := signInAsAdministrator(t, product)
	got := &answers{asked: map[string]bool{}, findings: map[string]string{}}
	proxy := httptest.NewServer(got.through(t, product))
	defer proxy.Close()
	askEveryOperation(t, tool, proxy.URL, cookie, token)

	got.Lock()
	defer got.Unlock()
	for _, problem := range got.outside {
		t.Errorf("the tool asked what the contract does not have: %s", problem)
	}
	operations, err := openapitest.Operations()
	if err != nil {
		t.Fatal(err)
	}
	// A tool that asked nothing, or half of the contract, has checked as much.
	for _, operation := range operations {
		_, path, _ := strings.Cut(operation, " ")
		asked, why := got.asked[operation], unaskable[operation]
		switch {
		case unaskedPaths.MatchString(path):
			if asked {
				t.Errorf("the tool asked %s, which it is not sent to", operation)
			}
		case why != "" && asked:
			t.Errorf("the tool asks %s now: take it out of unaskable", operation)
		case why == "" && !asked:
			t.Errorf("the tool did not ask %s: find out why, and name it in unaskable if it cannot", operation)
		}
	}
	known, err := readList(findingsList)
	if err != nil {
		t.Fatal(err)
	}
	found := slices.Sorted(maps.Keys(got.findings))
	if unlisted := difference(found, known); len(unlisted) > 0 {
		var lines []string
		for _, finding := range unlisted {
			lines = append(lines, strings.TrimSpace(finding+"  "+got.findings[finding]))
		}
		t.Errorf("answers that leave the contract and are not in %s (%d).\n"+
			"Declare the status in the contract (api/), or make the answer what the contract says:\n  %s",
			findingsList, len(unlisted), strings.Join(lines, "\n  "))
	}
	if gone := difference(known, found); len(gone) > 0 {
		t.Errorf("in %s, but the tool no longer gets these answers (%d).\nTake off the list:\n  %s",
			findingsList, len(gone), strings.Join(gone, "\n  "))
	}
	if !t.Failed() {
		automaticRan.Store(true)
	}
}

// startProductService builds cmd/anas-api, starts it with the fake host and
// a state of its own, and returns its address once it answers.
func startProductService(t *testing.T) string {
	t.Helper()
	directory := t.TempDir()
	binary := filepath.Join(directory, "anas-api")
	if output, err := exec.Command("go", "build", "-o", binary, "github.com/zhongwater123/A-NAS/cmd/anas-api").CombinedOutput(); err != nil {
		t.Fatalf("build the Product Service: %v\n%s", err, output)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	log, err := os.Create(filepath.Join(directory, "anas-api.log"))
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command(binary)
	// The settings of the machine's own A-NAS, if it has any, stay out.
	for _, setting := range os.Environ() {
		if !strings.HasPrefix(setting, "ANAS_") {
			command.Env = append(command.Env, setting)
		}
	}
	command.Env = append(command.Env, "ANAS_HOSTSTATE_MODE=fake", "ANAS_HTTP_ADDR="+address,
		"ANAS_STATE_DIR="+filepath.Join(directory, "state"))
	command.Stdout, command.Stderr = log, log
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = command.Process.Kill()
		_ = command.Wait()
		_ = log.Close()
		if t.Failed() {
			if said, err := os.ReadFile(log.Name()); err == nil {
				t.Logf("the Product Service said, at its end:\n%s", said[max(0, len(said)-4000):])
			}
		}
	})
	product := "http://" + address
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		response, err := http.Get(product + "/api/v1/setup/status")
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return product
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the Product Service does not answer at %s: %v", product, err)
		}
	}
}

// signInAsAdministrator enables the first administrator of a new Product
// Service, with a password made here, and returns the session that enabling
// signs in: its cookie and CSRF token.
func signInAsAdministrator(t *testing.T, product string) (cookie, token string) {
	t.Helper()
	secret := make([]byte, 16)
	if _, err := rand.Read(secret); err != nil {
		t.Fatal(err)
	}
	account, err := json.Marshal(map[string]string{"username": "contract", "password": hex.EncodeToString(secret)})
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.Post(product+"/api/v1/setup/admin", "application/json", bytes.NewReader(account))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if err != nil || response.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/setup/admin = %d %s, %v; want 201", response.StatusCode, body, err)
	}
	var session struct {
		Token string `json:"csrfToken"`
	}
	if err := json.Unmarshal(body, &session); err != nil {
		t.Fatal(err)
	}
	token = session.Token
	for _, set := range response.Cookies() {
		if set.Name == "anas_session" {
			cookie = set.Value
		}
	}
	if cookie == "" || token == "" {
		t.Fatal("signing in gave no session cookie or no CSRF token")
	}
	return cookie, token
}

// askEveryOperation runs the tool against address, as the administrator.
func askEveryOperation(t *testing.T, tool, address, cookie, token string) {
	t.Helper()
	directory := t.TempDir()
	contract := filepath.Join(directory, "openapi.yaml")
	if err := os.WriteFile(contract, api.Bundle, 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(tool, "run", contract, "--url", address,
		"--header", "Cookie: anas_session="+cookie, "--header", "X-CSRF-Token: "+token,
		"--exclude-path-regex", unaskedPaths.String(),
		// The requests the contract's limits give, one after the other.
		"--phases", "coverage", "--mode", "positive", "--workers", "1", "--seed", "1",
		// The answers are judged here, not by the tool: one check of its own
		// has to be named, and it stops at none.
		"--checks", "not_a_server_error", "--continue-on-failure",
		"--request-timeout", "20", "--generation-database", "none", "--no-color")
	command.Dir = directory
	output, err := command.CombinedOutput()
	// The tool exits with 1 when a check of its own failed.
	if exit, exited := errors.AsType[*exec.ExitError](err); err != nil && (!exited || exit.ExitCode() != 1) {
		t.Fatalf("%s: %v\n%s", tool, err, output[max(0, len(output)-4000):])
	}
}

// answers are what the tool got, as the proxy saw it.
type answers struct {
	sync.Mutex
	// asked are the operations the tool asked.
	asked map[string]bool
	// findings are the answers that leave the contract, each as a line of
	// findingsList ("METHOD /path STATUS in which way"), with the validator's
	// words for the first of its kind.
	findings map[string]string
	// outside are requests the contract has no operation for.
	outside []string
}

// through returns a proxy to the Product Service that judges every answer.
func (a *answers) through(t *testing.T, product string) http.Handler {
	t.Helper()
	target, err := url.Parse(product)
	if err != nil {
		t.Fatal(err)
	}
	return &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(target)
			// Without the tool's own, the transport asks for gzip and
			// unpacks the answer before it is judged.
			request.Out.Header.Del("Accept-Encoding")
		},
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			if strings.HasPrefix(response.Header.Get("Content-Type"), "text/event-stream") {
				a.judge(request.Method, request.URL.RequestURI(), response.StatusCode, response.Header, nil, false)
				return nil
			}
			body, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
			if err != nil {
				return err
			}
			rest := response.Body
			response.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(body), rest), rest}
			a.judge(request.Method, request.URL.RequestURI(), response.StatusCode, response.Header, body, len(body) <= maxAnswer)
			return nil
		},
	}
}

// judge notes one answer. An answer whose body the proxy did not hold whole
// counts as asked and is not checked.
func (a *answers) judge(method, target string, status int, header http.Header, body []byte, whole bool) {
	a.Lock()
	defer a.Unlock()
	operation, input, err := openapitest.Find(method, target)
	if err != nil {
		// Before its requests the tool tries what the server takes at all,
		// on paths of its own.
		if strings.HasPrefix(target, "/api/") {
			a.outside = append(a.outside, fmt.Sprintf("%s %s: %v", method, target, err))
		}
		return
	}
	a.asked[operation] = true
	if !whole {
		return
	}
	err = openapitest.Response(input, status, header, body)
	if err == nil {
		return
	}
	kind := "wrong body"
	if errors.Is(err, openapitest.ErrUndeclaredStatus) {
		kind = "undeclared status"
	}
	finding := fmt.Sprintf("%s %d %s", operation, status, kind)
	if _, seen := a.findings[finding]; !seen {
		detail := strings.Join(strings.Fields(err.Error()), " ")
		a.findings[finding] = detail[:min(len(detail), 240)]
	}
}
