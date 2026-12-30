package photos_test

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// An ID card with made-up numbers whose check digits hold, a phone number
// and a long serial number, none a real person's.
const (
	idCardText = "姓名 张三\n性别 男 民族 汉\n出生 1990年1月1日\n住址 某市某路1号\n公民身份号码 440306199001011236\n" +
		"电话 138 1234 5678\n编号 123456789012345"
	idCardAnswer = `{"姓名": "张三", "性别": "男", "民族": "汉", "出生": "1990年1月1日", "住址": "某市某路1号", ` +
		`"公民身份号码": "440306199001011236"}`
)

const (
	idNumberRead      = "440306199001011236"
	idNumberCorrected = "440306199001011252"
)

// newIDCardLibrary has an ID card of alice's in the shared library, read,
// whose number she corrected. Its text also holds numbers split over lines
// and in full-width digits, and its address, which is no secret, the phone
// number.
func newIDCardLibrary(t *testing.T) (*textLibrary, photos.Asset) {
	t.Helper()
	embedder := newReadingEmbedder()
	embedder.text = idCardText + "\n会员 6222 0200\n0000 0000 001\n积分卡 ６２２８ ４８００ １２３４ ５６７８ ９０３"
	embedder.answer = strings.Replace(idCardAnswer, "某市某路1号", "某市某路1号 电话13812345678", 1)
	l := newTextLibrary(t, embedder)
	card, err := l.service.Copy(context.Background(), namedAlice, l.document.ID, l.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	l.read(t)
	if _, err := l.service.CorrectText(context.Background(), namedAlice, card.ID, "公民身份号码", idNumberCorrected); err != nil {
		t.Fatal(err)
	}
	return l, card
}

func assistantOf(p photos.Principal) photos.Principal {
	p.Assistant = true
	return p
}

// textOf is a photo's text as p gets it.
func (l *textLibrary) textOf(t *testing.T, p photos.Principal, asset photos.Asset) photos.PhotoText {
	t.Helper()
	text, err := l.service.Text(context.Background(), p, asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

func TestCorrectionsBelongToThePhotoInEveryLibrary(t *testing.T) {
	ctx, at := context.Background(), newClock().Now()
	l := newTextLibrary(t, newReadingEmbedder())
	shared, err := l.service.Copy(ctx, namedAlice, l.document.ID, l.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	l.read(t)
	// want is the receipt's text with this total.
	asRead := photos.TextField{Name: "合计", Value: "¥35.80", Read: "¥35.80", Reasons: []string{"not_in_text"}}
	wantTotal := func(when string, total photos.TextField) {
		t.Helper()
		want := photos.PhotoText{Status: photos.TextRead, Kind: "receipt", Complete: true, Model: "reader-1",
			Text: "某某超市\n2024年05月06日\n合计 ¥35.50\n实收 50.00", Fields: []photos.TextField{
				{Name: "商户", Value: "某某超市", Read: "某某超市", Passed: true},
				{Name: "日期", Value: "2024年05月06日", Read: "2024年05月06日", Passed: true},
				total,
			}}
		for p, asset := range map[*photos.Principal]photos.Asset{&namedAlice: l.document, &namedBob: shared} {
			if got := l.textOf(t, *p, asset); !reflect.DeepEqual(got, want) {
				t.Fatalf("%s: %s's text = %+v\nwant %+v", when, p.Username, got, want)
			}
		}
	}
	wantTotal("as read", asRead)

	// Bob corrects it in the shared library, and nobody needs to look at it
	// any more. The same value again changes nothing.
	if _, err := l.service.CorrectText(ctx, namedBob, shared.ID, "合计", " ¥35.50 "); err != nil {
		t.Fatal(err)
	}
	if _, err := l.service.CorrectText(ctx, namedAlice, l.document.ID, "合计", "¥35.50"); err != nil {
		t.Fatal(err)
	}
	wantTotal("corrected", photos.TextField{Name: "合计", Value: "¥35.50", Read: "¥35.80", Passed: true,
		Correction: &photos.TextCorrection{UserID: "user:bob", Username: "bob", At: at}})

	// Alice takes it back from her library, once.
	if _, err := l.service.RestoreText(ctx, namedAlice, l.document.ID, "合计"); err != nil {
		t.Fatal(err)
	}
	wantTotal("restored", asRead)
	if _, err := l.service.RestoreText(ctx, namedAlice, l.document.ID, "合计"); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("restoring a field not corrected: error = %v", err)
	}

	// Everyone who sees the photo sees who changed what, from which library.
	changes, err := l.service.TextChanges(ctx, namedBob, shared.ID)
	if want := []photos.TextChange{
		{Field: "合计", Old: "¥35.50", New: "¥35.80", Restored: true, UserID: "user:alice", Username: "alice", At: at,
			Library: photos.TextChangeLibrary{ID: l.private.ID, Kind: photos.LibraryKindPrivate, OwnerName: "alice"}},
		{Field: "合计", Old: "¥35.80", New: "¥35.50", UserID: "user:bob", Username: "bob", At: at,
			Library: photos.TextChangeLibrary{ID: l.shared.ID, Kind: photos.LibraryKindShared}},
	}; err != nil || !reflect.DeepEqual(changes, want) {
		t.Fatalf("TextChanges() = %+v, %v\nwant %+v", changes, err, want)
	}
}

func TestACorrectionMustFitAFieldOfAReadingSomeoneMayChange(t *testing.T) {
	ctx := context.Background()
	l := newTextLibrary(t, newReadingEmbedder())
	off, err := l.service.Copy(ctx, namedAlice, l.document.ID, l.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	trashed, err := l.service.Copy(ctx, namedAlice, l.document.ID, l.private.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	l.read(t)
	if _, err := l.service.SetTexts(ctx, admin, l.shared.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := l.service.Trash(ctx, namedAlice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	viewer := photos.Principal{UserID: "user:admin", Username: "admin", Admin: true, Viewing: []photos.ViewingGrant{
		{GrantID: "viewing:1", OwnerUserID: namedAlice.UserID, ExpiresAt: time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)},
	}}
	longest := strings.Repeat("九", photos.MaxCorrectionRunes)
	before := everythingStored(t, catalogDB(t, l.root))
	for name, attempt := range map[string]struct {
		p          photos.Principal
		asset      photos.Asset
		field, val string
		want       error
	}{
		"too long":                  {namedAlice, l.document, "合计", longest + "九", photos.ErrInvalidText},
		"a control character":       {namedAlice, l.document, "合计", "35\x0050", photos.ErrInvalidText},
		"no such field":             {namedAlice, l.document, "卡号", "1", photos.ErrNotFound},
		"a photo not read":          {namedAlice, l.sea, "合计", "1", photos.ErrConflict},
		"a photo in the trash":      {namedAlice, trashed, "合计", "1", photos.ErrConflict},
		"with reading off":          {namedAlice, off, "合计", "1", photos.ErrConflict},
		"through a viewing grant":   {viewer, l.document, "合计", "1", photos.ErrForbidden},
		"as an assistant":           {assistantOf(namedAlice), l.document, "合计", "1", photos.ErrForbidden},
		"by someone who cannot see": {namedBob, l.document, "合计", "1", photos.ErrNotFound},
	} {
		if _, err := l.service.CorrectText(ctx, attempt.p, attempt.asset.ID, attempt.field, attempt.val); !errors.Is(err, attempt.want) {
			t.Errorf("%s: error = %v, want %v", name, err, attempt.want)
		}
	}
	unchanged(t, catalogDB(t, l.root), before)
	// The viewing administrator reads the text and its changes; nobody else
	// who may not see the photo does, nor an assistant the changes.
	for name, probe := range map[string]struct {
		p                   photos.Principal
		wantText, wantLines error
	}{
		"the viewer": {viewer, nil, nil},
		"bob":        {namedBob, photos.ErrNotFound, photos.ErrNotFound},
		"assistant":  {assistantOf(namedAlice), nil, photos.ErrForbidden},
	} {
		if _, err := l.service.Text(ctx, probe.p, l.document.ID); !errors.Is(err, probe.wantText) {
			t.Errorf("%s: Text() error = %v, want %v", name, err, probe.wantText)
		}
		if _, err := l.service.TextChanges(ctx, probe.p, l.document.ID); !errors.Is(err, probe.wantLines) {
			t.Errorf("%s: TextChanges() error = %v, want %v", name, err, probe.wantLines)
		}
	}
	if text, err := l.service.CorrectText(ctx, namedAlice, l.document.ID, "合计", longest); err != nil || fieldNamed(t, text, "合计").Value != longest {
		t.Fatalf("the longest correction = %+v, %v", text, err)
	}
}

// handles matches the handles an assistant gets for sensitive values, and in
// it what the window asks the photo service with.
var handles = regexp.MustCompile(`⟦[^·⟧]+·([0-9a-f]{6})⟧`)

// handleOf is that part of a handle.
func handleOf(t *testing.T, named string) string {
	t.Helper()
	found := handles.FindStringSubmatch(named)
	if found == nil || found[0] != named {
		t.Fatalf("%q is no handle", named)
	}
	return found[1]
}

func TestTheAssistantGetsHandlesInsteadOfSensitiveValues(t *testing.T) {
	l, card := newIDCardLibrary(t)
	text := l.textOf(t, assistantOf(namedAlice), card)
	encoded, err := json.Marshal(text)
	if err != nil {
		t.Fatal(err)
	}
	// None of the numbers, nor any part of one, outside the handles' random
	// letters, however it is printed.
	unhandled := handles.ReplaceAllString(string(encoded), "")
	for _, secret := range []string{"440306", "1990010", "1236", "1252", "138", "1234 5678", "12345678", "6222", "0200", "0000 0000", "６２２８", "6228", "903"} {
		if strings.Contains(unhandled, secret) {
			t.Errorf("the assistant's text holds %q: %s", secret, encoded)
		}
	}
	number, address := fieldNamed(t, text, "公民身份号码"), fieldNamed(t, text, "住址")
	if !number.Sensitive || !strings.HasPrefix(number.Value, "⟦身份证号·") || !strings.HasPrefix(number.Read, "⟦身份证号·") {
		t.Errorf("公民身份号码 for the assistant = %+v", number)
	}
	// One handle for each value: the ID number read, not the one alice set,
	// the phone number, which the address holds too, and the others. The
	// name, the birth date and the address are no secret.
	inText := handles.FindAllString(text.Text, -1)
	if len(inText) != 5 || inText[0] != number.Read {
		t.Fatalf("handles in the assistant's text = %v", inText)
	}
	if want := "某市某路1号 电话" + inText[1]; address.Sensitive || address.Value != want || address.Read != want {
		t.Errorf("住址 for the assistant = %+v, want %s", address, want)
	}
	if name, born := fieldNamed(t, text, "姓名").Value, fieldNamed(t, text, "出生").Value; name != "张三" || born != "1990年1月1日" {
		t.Errorf("姓名 and 出生 for the assistant = %s, %s", name, born)
	}
	// A handle stays the same for its member. It is kept by its field or its
	// number's order, never by a digest that would tell the number.
	if again := l.textOf(t, assistantOf(namedAlice), card); !reflect.DeepEqual(again, text) {
		t.Errorf("the assistant's text changed: %+v\nwas %+v", again, text)
	}
	if keys := stored(t, catalogDB(t, l.root), "SELECT key FROM text_handles ORDER BY key"); keys !=
		"field:公民身份号码; number:1; number:2; number:3; number:4; read:公民身份号码" {
		t.Errorf("the handles are kept as %s", keys)
	}
}

// The member whose assistant got a handle, and nobody else, gets the value it
// stands for: the window shows it in place of the handle, past the model.
func TestAMemberGetsTheValueAHandleStandsFor(t *testing.T) {
	ctx := context.Background()
	l, card := newIDCardLibrary(t)
	text := l.textOf(t, assistantOf(namedAlice), card)
	number, inText := fieldNamed(t, text, "公民身份号码"), handles.FindAllString(text.Text, -1)
	wantValue := func(p photos.Principal, named string, want photos.TextHandleValue) {
		t.Helper()
		if got, err := l.service.TextHandle(ctx, p, handleOf(t, named)); err != nil || got != want {
			t.Errorf("%s's TextHandle(%s) = %+v, %v; want %+v", p.Username, named, got, err, want)
		}
	}
	onCard := func(label, value string) photos.TextHandleValue {
		return photos.TextHandleValue{Label: label, Value: value, AssetID: card.ID, AssetName: card.Name}
	}
	wantValue(namedAlice, number.Value, onCard("身份证号", idNumberCorrected))
	// The text's numbers, as their digits.
	for i, want := range []photos.TextHandleValue{onCard("身份证号", idNumberRead), onCard("手机号", "13812345678"),
		onCard("号码", "123456789012345"), onCard("号码", "6222020000000000001"), onCard("卡号", "6228480012345678903")} {
		wantValue(namedAlice, inText[i], want)
	}

	// The handle is Alice's: Bob sees the photo and gets nothing by it, nor
	// does any assistant, hers included; Bob's own works for him.
	handle := handleOf(t, number.Value)
	for who, attempt := range map[string]struct {
		p      photos.Principal
		handle string
	}{
		"Bob":               {namedBob, handle},
		"Alice's assistant": {assistantOf(namedAlice), handle},
		"no handle":         {namedAlice, ""},
		"one never given":   {namedAlice, "ffffff"},
		"a handle's name":   {namedAlice, number.Value},
		"a handle and more": {namedAlice, handle + "0"},
	} {
		if _, err := l.service.TextHandle(ctx, attempt.p, attempt.handle); !errors.Is(err, photos.ErrNotFound) {
			t.Errorf("%s: TextHandle() error = %v, want not found", who, err)
		}
	}
	bobs := fieldNamed(t, l.textOf(t, assistantOf(namedBob), card), "公民身份号码").Value
	if bobs == number.Value {
		t.Error("Bob's assistant got Alice's handle")
	}
	wantValue(namedBob, bobs, onCard("身份证号", idNumberCorrected))

	// A handle follows its field: once the correction is taken back it stands
	// for what was read, and says so when that did not pass every check.
	change(t, catalogDB(t, l.root), `UPDATE texts SET checks = '{"公民身份号码":{"passed":false,"reasons":["bad_check_digit"]}}'`)
	if _, err := l.service.RestoreText(ctx, namedBob, card.ID, "公民身份号码"); err != nil {
		t.Fatal(err)
	}
	unchecked := onCard("身份证号", idNumberRead)
	unchecked.Unchecked = true
	wantValue(namedAlice, number.Value, unchecked)
	// With reading off, a library shows no text, and its handles nothing.
	if _, err := l.service.SetTexts(ctx, admin, l.shared.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := l.service.TextHandle(ctx, namedAlice, handle); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("TextHandle() with reading off: error = %v", err)
	}
}

// A document is found by its text, by what members call its type, which its
// text need not say, and by a number however it is spaced. An assistant
// cannot learn a number by searching for parts of it, and nobody finds the
// text of a photo they cannot see.
func TestDocumentsAreFoundByTheirTextWithinWhatTheReaderMayKnow(t *testing.T) {
	l, card := newIDCardLibrary(t)
	const nobody, member, assistantToo = 0, 1, 2
	for query, finders := range map[string]int{
		"张三": assistantToo, "某路": assistantToo,
		"身份证": assistantToo, "我的身份证号": assistantToo, "证件": assistantToo,
		"4403": member, "4403 0619-9001": member, "1236": member, "1252": member, "1381234": member, "12345678901": member,
		"62220200": member, "0000 0000": member, "6228 4800": member, "６２２８": member,
		"发票": nobody, "银行卡": nobody, "身": nobody,
	} {
		// Alice's own copy of the card is hers alone.
		for reader, copies := range map[*photos.Principal]int{&namedAlice: 2, &namedBob: 1} {
			for _, assistant := range []bool{false, true} {
				p, want := *reader, 0
				p.Assistant = assistant
				if finders == assistantToo || finders == member && !assistant {
					want = copies
				}
				if page := search(t, l.service, p, query); page.Texts != want {
					t.Errorf("%s (assistant: %v) searched for %q: %d found by text, want %d", p.Username, assistant, query, page.Texts, want)
				}
			}
		}
	}
	if found := search(t, l.service, namedBob, "张三").Assets; found[0].ID != card.ID {
		t.Errorf("Bob found %+v, want the shared card", found[0])
	}
}

// An assistant's model is in the cloud for now, so the assistant gets no view
// of a document, whichever side, of a photo whose text shows a number other
// than a mobile one, nor of a photo nobody has read yet. The member looks at
// all of them (docs/decisions/2026-11-10-assistant-view-of-documents.md).
func TestWhatTheAssistantMayLookAt(t *testing.T) {
	const back = "中华人民共和国\n居民身份证\n签发机关 某市公安局\n有效期限 2020.01.01-2040.01.01"
	look := func(t *testing.T, l *textLibrary, p photos.Principal, asset photos.Asset) error {
		t.Helper()
		view, err := l.service.View(context.Background(), p, asset.ID)
		if err == nil {
			_ = view.Reader.Close()
		}
		return err
	}
	for name, test := range map[string]struct {
		text, answer string
		model        string
		failure      error
		want         error
	}{
		"the front of an ID card":     {text: idCardText, answer: idCardAnswer, model: "reader-1", want: photos.ErrSensitivePhoto},
		"its back, without a number":  {text: back, answer: `{"签发机关": "某市公安局"}`, model: "reader-1", want: photos.ErrSensitivePhoto},
		"a receipt with a card":       {text: "城南便利店\n合计 ¥35.50\n会员 6222 0200\n0000 0000 001", answer: "{}", model: "reader-1", want: photos.ErrSensitivePhoto},
		"only a phone and an address": {text: "城南便利店 某市某路1号\n电话 138 1234 5678", answer: "{}", model: "reader-1"},
		"a photo waiting to be read":  {want: photos.ErrUnreadPhoto},
		"a photo that was not read":   {model: "reader-1", failure: photos.ErrAIRejected, want: photos.ErrUnreadPhoto},
	} {
		t.Run(name, func(t *testing.T) {
			embedder := newReadingEmbedder()
			embedder.text, embedder.answer, embedder.model, embedder.failure = test.text, test.answer, test.model, test.failure
			l := newTextLibrary(t, embedder)
			l.read(t)
			if err := look(t, l, assistantOf(namedAlice), l.document); !errors.Is(err, test.want) {
				t.Errorf("the assistant's View() error = %v, want %v", err, test.want)
			}
			for who, err := range map[string]error{
				"the member":                        look(t, l, namedAlice, l.document),
				"the assistant, at one not a text,": look(t, l, assistantOf(namedAlice), l.sea),
			} {
				if err != nil {
					t.Errorf("%s: View() error = %v", who, err)
				}
			}
			// With reading off the photos are looked at as before reading
			// existed.
			if _, err := l.service.SetTexts(context.Background(), namedAlice, l.private.ID, false); err != nil {
				t.Fatal(err)
			}
			if err := look(t, l, assistantOf(namedAlice), l.document); err != nil {
				t.Errorf("the assistant's View() with reading off: error = %v", err)
			}
		})
	}
}

func TestTextMatchesFollowNamesAndCountOnEveryPage(t *testing.T) {
	ctx := context.Background()
	embedder := newReadingEmbedder()
	root := filepath.Join(t.TempDir(), "photos")
	service := routeService(t, root, embedder, redRoute(t, "colour-1"))
	private, _ := libraries(t, service, namedAlice)
	importPhoto(t, service, namedAlice, private.ID, "", "超市.png", blue)
	receipt := importPhoto(t, service, namedAlice, private.ID, "", "a.png", red)
	importPhoto(t, service, namedAlice, private.ID, "", "b.png", green)
	index(t, service, embedder)

	// The name match, the text match, then the one other photo, the closest
	// by similarity.
	cursor := ""
	for i, want := range []string{"超市.png", "a.png", "b.png"} {
		page, err := service.Search(ctx, namedAlice, photos.SearchRequest{Query: "超市", Limit: 1, Cursor: cursor})
		if err != nil || len(page.Assets) != 1 || page.Assets[0].Name != want || page.Names != 1 || page.Texts != 1 || page.Closest != 3 {
			t.Fatalf("page %d = %+v, %v; want %s", i, page, err, want)
		}
		cursor = page.Next
	}

	// A correction of a field another document type has is not shown.
	change(t, catalogDB(t, root), `
INSERT INTO text_corrections(object_id, field, value, account, account_name, updated_at)
SELECT object_id, '卡号', '旧类型的更正', 'user:alice', 'alice', '2026-11-06T00:00:00.000000000Z' FROM assets WHERE id = ?`, receipt.ID)
	if _, err := service.CorrectText(ctx, namedAlice, receipt.ID, "商户", "城南便利店"); err != nil {
		t.Fatal(err)
	}
	// One character finds no text: nearly every text holds a common one.
	for query, want := range map[string]int{"城南便利店": 1, "旧类型的更正": 0, "超": 0} {
		if page := search(t, service, namedAlice, query); page.Texts != want {
			t.Errorf("search for %s found %d by text, want %d", query, page.Texts, want)
		}
	}
	if _, err := service.SetTexts(ctx, namedAlice, private.ID, false); err != nil {
		t.Fatal(err)
	}
	if page := search(t, service, namedAlice, "城南便利店"); page.Texts != 0 {
		t.Fatalf("search with reading off = %+v", page)
	}
	if details, err := service.Get(ctx, namedAlice, receipt.ID); err != nil || details.Text != "" {
		t.Fatalf("the details with reading off: Text = %q, %v", details.Text, err)
	}
}
