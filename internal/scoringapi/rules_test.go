//go:build linux

package scoringapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/scoring"
	"github.com/zhongwater123/A-NAS/internal/scoringapi"
)

// The tests in this file each hold one check of the module that could be
// taken out on 2026-11-30 with every test still passing.

func problem(recorder *httptest.ResponseRecorder) string {
	code, _ := problemAndMessage(recorder)
	return code
}

func problemAndMessage(recorder *httptest.ResponseRecorder) (code, message string) {
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(recorder.Body.Bytes(), &body)
	return body.Error.Code, body.Error.Message
}

// The module checks who calls itself, behind the session check in front of
// it (scoringapi.Start): its handler alone answers nobody.
func TestTheModuleAnswersNobodyAndSaysWhenItHasNoStore(t *testing.T) {
	a := setup(t)
	direct := func(handler http.Handler, path string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
		return recorder
	}
	for _, path := range []string{scoringapi.PathPrefix + "/me", scoringapi.PathPrefix + "/batches", scoringapi.AdminPrefix + "/batches", scoringapi.AdminPrefix + "/raters"} {
		withoutUser := scoringapi.New(a.store, sessions{}, "test", nil)
		if got := direct(withoutUser, path); got.Code != http.StatusUnauthorized || problem(got) != "authentication_required" {
			t.Errorf("GET %s for nobody = %d %s", path, got.Code, got.Body)
		}
		withoutStore := scoringapi.New(nil, sessions{}, "test", nil)
		if got := direct(withoutStore, path); got.Code != http.StatusServiceUnavailable || problem(got) != scoringapi.Unavailable {
			t.Errorf("GET %s without the store = %d %s", path, got.Code, got.Body)
		}
	}
}

func TestReferencePhotosAreForRatersAndAdministrators(t *testing.T) {
	a := setup(t)
	batch := a.createOpen(map[string]any{"name": "第一批", "source": "第一批", "required": 1, "rubric": "", "dimensions": []string{"overall"}})
	if code := a.call("admin-token", http.MethodPut, scoringapi.AdminPrefix+"/raters/user:alice", nil).Code; code != http.StatusNoContent {
		t.Fatalf("choosing alice: %d", code)
	}
	anchors := scoringapi.PathPrefix + "/batches/" + batch + "/anchors"
	for _, path := range []string{anchors, anchors + "/1/image"} {
		if got := a.call("bob-token", http.MethodGet, path, nil); got.Code != http.StatusForbidden || problem(got) != "not_rater" {
			t.Errorf("GET %s for a member nobody chose = %d %s", path, got.Code, got.Body)
		}
	}
	// The administrator set the batch up and sees its reference photos
	// without being a rater.
	for _, token := range []string{"alice-token", "admin-token"} {
		if got := a.call(token, http.MethodGet, anchors, nil); got.Code != http.StatusOK {
			t.Errorf("the reference photos for %s = %d %s", token, got.Code, got.Body)
		}
	}
}

// A score of a dimension has the form the first score has: 0 to 5 with at
// most two decimals. Refused, it must not be saved as 0.
func TestEveryDimensionsScoreHasTheFormOfAScore(t *testing.T) {
	a := setup(t)
	batch := a.createOpen(map[string]any{
		"name": "第一批", "source": "第一批", "required": 1, "rubric": "", "dimensions": []string{scoring.Overall, scoring.Sharpness},
	})
	if code := a.call("admin-token", http.MethodPut, scoringapi.AdminPrefix+"/raters/user:alice", nil).Code; code != http.StatusNoContent {
		t.Fatalf("choosing alice: %d", code)
	}
	claims := decode[struct {
		Items []struct{ Token string } `json:"items"`
	}](t, a.call("alice-token", http.MethodPost, scoringapi.PathPrefix+"/batches/"+batch+"/claims", nil))
	if len(claims.Items) == 0 {
		t.Fatal("alice holds no photo")
	}
	rating := scoringapi.PathPrefix + "/claims/" + claims.Items[0].Token + "/rating"
	answer := func(submission string, sharpness float64) *httptest.ResponseRecorder {
		return a.call("alice-token", http.MethodPut, rating, map[string]any{
			"submission": submission, "kind": "score", "score": 3, "scores": map[string]float64{scoring.Sharpness: sharpness}, "viewMs": 900,
		})
	}
	// Several refusals share the status and the code (a submission id of the
	// wrong form among them), so the message is checked too.
	for submission, sharpness := range map[string]float64{"alice-form-decimals": 3.333, "alice-form-over-five": 6, "alice-form-below-zero": -1} {
		got := answer(submission, sharpness)
		code, message := problemAndMessage(got)
		if got.Code != http.StatusUnprocessableEntity || code != "validation_failed" || !strings.Contains(message, "a score is 0 to 5") {
			t.Errorf("a sharpness of %v = %d %s", sharpness, got.Code, got.Body)
		}
	}
	if got := answer("alice-form-good", 3.5); got.Code != http.StatusOK {
		t.Fatalf("a sharpness of 3.5 = %d %s", got.Code, got.Body)
	}
}

func TestWithoutTheScoringFolderTheSourcesSayItIsMissing(t *testing.T) {
	a := setup(t)
	if err := os.RemoveAll(a.photos); err != nil {
		t.Fatal(err)
	}
	got := a.call("admin-token", http.MethodGet, scoringapi.AdminPrefix+"/sources", nil)
	if got.Code != http.StatusServiceUnavailable || problem(got) != "photos_folder_missing" {
		t.Fatalf("the sources without the scoring folder = %d %s", got.Code, got.Body)
	}
}
