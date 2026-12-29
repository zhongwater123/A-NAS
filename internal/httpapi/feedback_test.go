package httpapi_test

import (
	"bytes"
	"image"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/feedback"
	"github.com/zhongwater123/A-NAS/internal/feedbackapi"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// feedbackForm encodes a feedback form; images are PNG unless raw bytes are given.
type feedbackForm struct {
	text    string
	version int64
	keep    []string
	images  [][]byte
}

func (f feedbackForm) encode(t *testing.T) (string, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("text", f.text)
	if f.version > 0 {
		_ = writer.WriteField("version", strconv.FormatInt(f.version, 10))
	}
	for _, id := range f.keep {
		_ = writer.WriteField("keep", id)
	}
	for index, data := range f.images {
		part, err := writer.CreateFormFile("image", "screenshot-"+strconv.Itoa(index)+".png")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = part.Write(data)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return body.String(), writer.FormDataContentType()
}

func feedbackPNG(t *testing.T) []byte {
	t.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func openFeedback(t *testing.T) *feedback.Store {
	t.Helper()
	store, err := feedback.Open(filepath.Join(t.TempDir(), "feedback.db"), feedback.Options{})
	if err != nil {
		t.Fatalf("open feedback: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

// feedbackRequest sends a request as a signed-in account; csrf adds the
// session's token.
func feedbackRequest(account signedIn, method, path, contentType, body string, csrf bool) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.AddCookie(account.cookie)
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if csrf {
		request.Header.Set("X-CSRF-Token", account.csrf)
	}
	recorder := httptest.NewRecorder()
	account.handler.ServeHTTP(recorder, request)
	return recorder
}

const feedbackPath = "/api/v1/feedback"

// sendFeedback sends a form and checks the answer; the item it answers is
// what everyone then reads in the list.
func (r resident) sendFeedback(method, path string, form feedbackForm, want int) feedback.Item {
	r.t.Helper()
	body, contentType := form.encode(r.t)
	return r.listedFeedback(r.do(method, path, body, map[string]string{"Content-Type": contentType}, want))
}

func (r resident) listedFeedback(answer *httptest.ResponseRecorder) feedback.Item {
	r.t.Helper()
	var item feedback.Item
	decode(r.t, answer.Body, &item)
	if items := r.feedbackItems(); len(items) != 1 || !reflect.DeepEqual(items[0], item) {
		r.t.Fatalf("answered %+v, the list holds %+v", item, items)
	}
	return item
}

func (r resident) feedbackItems() []feedback.Item {
	r.t.Helper()
	var list struct{ Items []feedback.Item }
	r.read(feedbackPath, &list)
	return list.Items
}

func (r resident) refusedFeedback(method, path string, form feedbackForm, status int, code string) {
	r.t.Helper()
	body, contentType := form.encode(r.t)
	recorder := httptest.NewRecorder()
	r.handler.ServeHTTP(recorder, r.request(method, path, body, map[string]string{"Content-Type": contentType}))
	if recorder.Code != status || answerCode(recorder) != code {
		r.t.Errorf("%s %s with %.40q = %d %s, want %d %s", method, path, form.text, recorder.Code, recorder.Body.String(), status, code)
	}
}

func TestFeedbackIsOneListEverySignedInAccountEdits(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{Feedback: feedbackapi.New(openFeedback(t), nil)})
	pending := func(want string) {
		t.Helper()
		for _, reader := range []resident{h.owner, h.alice} {
			if got := reader.do(http.MethodGet, feedbackPath+"/summary", "", nil, http.StatusOK).Body.String(); got != `{"pending":`+want+"}\n" {
				t.Fatalf("feedback summary = %s, want %s pending", got, want)
			}
		}
	}
	screenshot := [][]byte{feedbackPNG(t)}
	showsScreenshot := func(itemPath, imageID string) {
		t.Helper()
		picture := h.owner.do(http.MethodGet, itemPath+"/images/"+imageID, "", nil, http.StatusOK)
		if !bytes.Equal(picture.Body.Bytes(), screenshot[0]) || picture.Header().Get("Content-Type") != "image/png" ||
			picture.Header().Get("X-Content-Type-Options") != "nosniff" || picture.Header().Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
			t.Fatalf("image = %d bytes with %v", picture.Body.Len(), picture.Header())
		}
	}
	pending("0")
	item := h.alice.sendFeedback(http.MethodPost, feedbackPath, feedbackForm{text: "上传 2 GB 文件时卡住", images: screenshot}, http.StatusCreated)
	if item.Text != "上传 2 GB 文件时卡住" || item.CreatedBy != "alice" || len(item.Images) != 1 {
		t.Fatalf("created = %+v", item)
	}
	pending("1")
	path := feedbackPath + "/" + item.ID
	showsScreenshot(path, item.Images[0].ID)

	// The administrator rewrites it and drops the screenshot; the member's
	// copy is now stale.
	edited := h.owner.sendFeedback(http.MethodPut, path, feedbackForm{text: "上传大文件时进度停在 99%", version: item.Version}, http.StatusOK)
	if edited.Text != "上传大文件时进度停在 99%" || edited.UpdatedBy != "owner" || len(edited.Images) != 0 {
		t.Fatalf("edited = %+v", edited)
	}
	h.alice.refusedFeedback(http.MethodPut, path, feedbackForm{text: "旧", version: item.Version}, http.StatusConflict, "feedback_changed")
	resolved := h.alice.listedFeedback(h.alice.do(http.MethodPatch, path, `{"resolved":true}`, nil, http.StatusOK))
	if !resolved.Resolved || resolved.ResolvedBy != "alice" {
		t.Fatalf("resolved = %+v", resolved)
	}
	pending("0")

	// A member replies with a screenshot, the administrator rewrites that
	// reply and then deletes it.
	reply := h.alice.sendFeedback(http.MethodPost, path+"/comments", feedbackForm{text: "我这边也能复现", images: screenshot}, http.StatusCreated).Comments[0]
	if reply.Text != "我这边也能复现" || reply.CreatedBy != "alice" || len(reply.Images) != 1 {
		t.Fatalf("reply = %+v", reply)
	}
	showsScreenshot(path, reply.Images[0].ID)
	replyPath := path + "/comments/" + reply.ID
	rewritten := h.owner.sendFeedback(http.MethodPut, replyPath, feedbackForm{text: "已在 1.0.2 修复", version: reply.Version, keep: []string{reply.Images[0].ID}}, http.StatusOK).Comments[0]
	if rewritten.Text != "已在 1.0.2 修复" || rewritten.UpdatedBy != "owner" || len(rewritten.Images) != 1 {
		t.Fatalf("rewritten = %+v", rewritten)
	}
	h.alice.refusedFeedback(http.MethodPut, replyPath, feedbackForm{text: "旧", version: reply.Version}, http.StatusConflict, "comment_changed")
	if without := h.owner.listedFeedback(h.owner.do(http.MethodDelete, replyPath, "", nil, http.StatusOK)); len(without.Comments) != 0 {
		t.Fatalf("after deleting the reply = %+v", without)
	}
	h.owner.refused(http.MethodDelete, replyPath, "", http.StatusNotFound, "comment_not_found")

	if reopened := h.alice.listedFeedback(h.alice.do(http.MethodPatch, path, `{"resolved":false}`, nil, http.StatusOK)); reopened.Resolved {
		t.Fatalf("reopened = %+v", reopened)
	}
	pending("1")
	h.owner.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	if left := h.alice.feedbackItems(); len(left) != 0 {
		t.Fatalf("list after deleting = %+v", left)
	}
	h.owner.refused(http.MethodDelete, path, "", http.StatusNotFound, "not_found")
}

// The panel words these refusals by their code (web/src/feedback/api.ts); a
// refused form leaves nothing behind.
func TestFeedbackRefusesWhatItCannotKeep(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{Feedback: feedbackapi.New(openFeedback(t), nil)})
	picture := feedbackPNG(t)
	large := make([]byte, feedback.MaxImageBytes+1)
	for _, refused := range []struct {
		form   feedbackForm
		status int
		code   string
	}{
		{feedbackForm{}, http.StatusBadRequest, "feedback_empty"},
		{feedbackForm{text: strings.Repeat("长", feedback.MaxTextRunes+1)}, http.StatusBadRequest, "text_too_long"},
		{feedbackForm{images: slices.Repeat([][]byte{picture}, feedback.MaxImages+1)}, http.StatusBadRequest, "too_many_images"},
		{feedbackForm{images: [][]byte{large}}, http.StatusRequestEntityTooLarge, "image_too_large"},
		{feedbackForm{images: [][]byte{[]byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)}}, http.StatusUnsupportedMediaType, "unsupported_image"},
		{feedbackForm{text: "新的", version: 1}, http.StatusBadRequest, "invalid_request"},
		{feedbackForm{text: "新的", keep: []string{"feedback-image:1"}}, http.StatusBadRequest, "invalid_request"},
	} {
		h.alice.refusedFeedback(http.MethodPost, feedbackPath, refused.form, refused.status, refused.code)
	}
	h.alice.refused(http.MethodPost, feedbackPath, `{"text":"不是表单"}`, http.StatusBadRequest, "invalid_request")
	if left := h.alice.feedbackItems(); len(left) != 0 {
		t.Fatalf("refused forms left %+v", left)
	}

	item := h.alice.sendFeedback(http.MethodPost, feedbackPath, feedbackForm{images: slices.Repeat([][]byte{picture}, feedback.MaxImages)}, http.StatusCreated)
	h.alice.refusedFeedback(http.MethodPut, feedbackPath+"/"+item.ID, feedbackForm{text: "没有版本"}, http.StatusBadRequest, "invalid_request")
	h.alice.refused(http.MethodPatch, feedbackPath+"/"+item.ID, `{}`, http.StatusBadRequest, "invalid_request")
	if left := h.alice.feedbackItems(); len(left) != 1 || !reflect.DeepEqual(left[0], item) {
		t.Fatalf("refused edits left %+v, want %+v", left, item)
	}
}
