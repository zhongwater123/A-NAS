package familyapi

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/eink"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// E-ink screens (docs/specs/eink-screens.md). Administrators pair them under
// ScreensPrefix; the screens ask under EinkPrefix with their device tokens,
// which arrive as serviceproxy.DeviceTokenHeader.
const (
	EinkPrefix    = "/api/v1/eink"
	ScreensPrefix = EinkPrefix + "/screens"
	// The three device paths the firmware knows (0.2.5 and later).
	NextPath    = EinkPrefix + "/next"
	PicturePath = EinkPrefix + "/screen.bin"
	BarPath     = EinkPrefix + "/screen-bar.bin"
)

// deviceTime is how the firmware reads server_time and next_at: local time
// to the second, without a zone.
const deviceTime = "2006-01-02T15:04:05"

func (h *handler) screenRoutes() map[string]route {
	return map[string]route{
		"GET ":                    h.screens,
		"POST ":                   h.addScreen,
		"PATCH /{screenID}":       h.changeScreen,
		"DELETE /{screenID}":      h.removeScreen,
		"GET /{screenID}/picture": h.screenPicture,
		"GET /visitor":            h.visitor,
		"PUT /visitor":            h.setVisitorWiFi,
		"POST /visitor":           h.openVisitor,
	}
}

func (h *handler) deviceRoutes() map[string]http.HandlerFunc {
	return map[string]http.HandlerFunc{
		"GET " + NextPath:    h.deviceNext,
		"GET " + PicturePath: h.devicePicture,
		"GET " + BarPath:     h.deviceBar,
	}
}

// ScreenEndpoints are the operations administrators use under ScreensPrefix.
func ScreenEndpoints() []apiroute.Endpoint { return endpointsUnder(ScreensPrefix) }

// DeviceEndpoints are the three operations screens call with device tokens.
func DeviceEndpoints() []apiroute.Endpoint {
	var endpoints []apiroute.Endpoint
	for _, endpoint := range endpointsUnder(EinkPrefix) {
		if !strings.HasPrefix(endpoint.Pattern, ScreensPrefix) {
			endpoints = append(endpoints, endpoint)
		}
	}
	return endpoints
}

func endpointsUnder(prefix string) []apiroute.Endpoint {
	var endpoints []apiroute.Endpoint
	for _, endpoint := range New(nil, nil, nil).(*handler).mux.Endpoints() {
		if endpoint.Pattern == prefix || strings.HasPrefix(endpoint.Pattern, prefix+"/") {
			endpoints = append(endpoints, endpoint)
		}
	}
	return endpoints
}

// administrator refuses anyone but an administrator, besides the Product
// Service's own check of the admin posture.
func administrator(w http.ResponseWriter, r *http.Request) bool {
	user, _ := accounts.UserFrom(r.Context())
	if user.Role != accounts.RoleAdmin {
		httpjson.WriteError(w, http.StatusForbidden, "forbidden", "administrator permission is required")
		return false
	}
	return true
}

type screenName struct {
	Name string `json:"name"`
}

// screenChange is what PATCH may change; a field left out stays.
type screenChange struct {
	Name        *string `json:"name"`
	Role        *string `json:"role"`
	PollMinutes *int    `json:"pollMinutes"`
}

type pairedScreen struct {
	Screen family.Screen `json:"screen"`
	// Token is shown this once; the NAS keeps only its hash.
	Token string `json:"token"`
}

func (h *handler) screens(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	screens, err := h.store.Screens(r.Context())
	h.reply(w, r, http.StatusOK, items[family.Screen]{Items: screens}, err)
}

func (h *handler) addScreen(w http.ResponseWriter, r *http.Request, actor family.Actor) {
	if !administrator(w, r) {
		return
	}
	var body screenName
	if !httpjson.Read(w, r, 1<<10, &body) {
		return
	}
	screen, token, err := h.store.AddScreen(r.Context(), actor, body.Name)
	h.reply(w, r, http.StatusCreated, pairedScreen{Screen: screen, Token: token}, err)
}

func (h *handler) changeScreen(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	var body screenChange
	if !httpjson.Read(w, r, 1<<10, &body) {
		return
	}
	screen, err := h.store.ChangeScreen(r.Context(), r.PathValue("screenID"),
		family.ScreenChange{Name: body.Name, Role: body.Role, PollMinutes: body.PollMinutes})
	h.reply(w, r, http.StatusOK, screen, err)
}

func (h *handler) removeScreen(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	h.reply(w, r, http.StatusNoContent, nil, h.store.RemoveScreen(r.Context(), r.PathValue("screenID")))
}

// screenPicture draws what a screen would show now, for its administrator
// and the administrator's VNAS to look at, as a PNG. The notice about the
// NAS's health is left out: administrators see that in 系统.
func (h *handler) screenPicture(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	screen, err := h.store.Screen(r.Context(), r.PathValue("screenID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	f, ok := h.drawer(w, r)
	if !ok {
		return
	}
	now := h.store.Now()
	content, err := h.content(r.Context(), now, screen.Role, "", f)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, content.draw(f, now)); err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Content-Length", strconv.Itoa(encoded.Len()))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(encoded.Bytes())
}

// visitorWiFi is the guests' Wi-Fi an administrator saves; a password left
// out keeps the saved one, an empty one makes the network open.
type visitorWiFi struct {
	SSID     string  `json:"ssid"`
	Password *string `json:"password"`
}

type visitorSwitch struct {
	On bool `json:"on"`
}

// visitor is visitor mode as Settings shows it, without the password
// (docs/specs/eink-visitor-mode.md).
func (h *handler) visitor(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	state, err := h.store.VisitorState(r.Context())
	h.reply(w, r, http.StatusOK, state, err)
}

func (h *handler) setVisitorWiFi(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	var body visitorWiFi
	if !httpjson.Read(w, r, 1<<10, &body) {
		return
	}
	state, err := h.store.SetVisitorWiFi(r.Context(), body.SSID, body.Password)
	h.reply(w, r, http.StatusOK, state, err)
}

// openVisitor turns visitor mode on for family.VisitorHours, or off. The
// screens show it, or go back, the next time they ask.
func (h *handler) openVisitor(w http.ResponseWriter, r *http.Request, _ family.Actor) {
	if !administrator(w, r) {
		return
	}
	var body visitorSwitch
	if !httpjson.Read(w, r, 1<<10, &body) {
		return
	}
	state, err := h.store.OpenVisitor(r.Context(), body.On)
	h.reply(w, r, http.StatusOK, state, err)
}

// hostNotice is written at the bottom left of every picture while the
// Product Service says the NAS needs an administrator.
const hostNotice = "NAS 需要管理员看一下"

// notice is the notice for a screen's question: hostNotice when the
// Product Service attached its header.
func notice(r *http.Request) string {
	if r.Header.Get(serviceproxy.HostAttentionHeader) == "1" {
		return hostNotice
	}
	return ""
}

// device finds the screen behind the request's device token.
func (h *handler) device(w http.ResponseWriter, r *http.Request) (family.Screen, bool) {
	screen, err := h.store.ScreenByToken(r.Context(), r.Header.Get(serviceproxy.DeviceTokenHeader))
	if errors.Is(err, family.ErrScreenToken) {
		httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "the device token is invalid or the screen was removed")
		return family.Screen{}, false
	}
	if err != nil {
		h.fail(w, r, err)
		return family.Screen{}, false
	}
	return screen, true
}

// deviceAnswer is what a screen is told; the firmware reads these names.
type deviceAnswer struct {
	Action     string `json:"action"`
	Reason     string `json:"reason"`
	Key        string `json:"key"`
	Bin        string `json:"bin,omitempty"`
	Bar        string `json:"bar"`
	ServerTime string `json:"server_time"`
	NextAt     string `json:"next_at"`
}

func (h *handler) deviceNext(w http.ResponseWriter, r *http.Request) {
	screen, ok := h.device(w, r)
	if !ok {
		return
	}
	now := h.store.Now()
	// Without fonts the key goes by the whole words; the picture cannot be
	// drawn either until they are back. fonts logs a failed load, once a
	// minute at most.
	f, _ := fonts.get()
	content, err := h.content(r.Context(), now, screen.Role, notice(r), f)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	key := content.key + ":bw"
	query := r.URL.Query()
	shown, dirty, pressed := deviceAsk(query)
	decision := eink.Decide(eink.Ask{
		Now: now, Known: screen.SeenAt != nil, Shown: shown, Current: key, Dirty: dirty, Pressed: pressed,
		Poll: time.Duration(screen.PollMinutes) * time.Minute, Turn: content.turn,
		Called: screen.NextAt != nil && eink.AtNight(screen.NextAt.In(now.Location())), Over: content.over(shown),
	})
	answer := deviceAnswer{Action: decision.Action, Reason: decision.Reason, Key: key, Bar: BarPath,
		ServerTime: now.Format(deviceTime), NextAt: decision.NextAt.Format(deviceTime)}
	if decision.Action == eink.ActionFull {
		answer.Bin = PicturePath + "?h=" + content.key
	}
	// What the screen shows is what it said: told to redraw, it has not
	// drawn anything until it fetched the picture, which may still fail. Its
	// next question says what it drew.
	if err := h.store.RecordAsk(r.Context(), screen.ID, shown, now, decision.NextAt, deviceReport(query)); err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, answer)
}

// deviceAsk reads what a screen says about its picture: the key it shows,
// whether it pasted its offline bar over it, and whether someone pressed
// its power key. A shown that is not a key the NAS hands out is taken as
// none, as from a screen just switched on.
func deviceAsk(query url.Values) (shown string, dirty, pressed bool) {
	if shown = query.Get("shown"); !shownKey.MatchString(shown) {
		shown = ""
	}
	return shown, query.Get("dirty") == "1", query.Get("force") == "手动"
}

// shownKey is the form of the keys in deviceAnswer.Key.
var shownKey = regexp.MustCompile(`^[0-9a-f]{16}:bw$`)

// fonts are Noto Sans CJK from Debian's fonts-noto-cjk, which the a-nas-host
// package depends on.
var fonts = &fontCache{load: func() (*eink.Fonts, error) { return eink.LoadFonts(eink.FontDir) }}

// fontCache reads the fonts on the first picture and keeps them once read.
// A failure is not kept: the next picture reads them again, so fonts that
// were briefly missing, as while apt replaces them, come back without a
// restart.
type fontCache struct {
	load func() (*eink.Fonts, error)
	// now is the clock that times a failed load out, time.Now when nil.
	now   func() time.Time
	mu    sync.Mutex
	fonts *eink.Fonts
	// failure is the last load's error, kept until fontRetry has passed:
	// every screen's question measures with the fonts, and reading 20 MB of
	// fonts that are missing or half replaced on each of them would queue
	// the screens behind this lock.
	failure  error
	failedAt time.Time
}

// fontRetry is how long a failed load of the fonts answers before they are
// read again.
const fontRetry = time.Minute

func (c *fontCache) get() (*eink.Fonts, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fonts != nil {
		return c.fonts, nil
	}
	clock := c.now
	if clock == nil {
		clock = time.Now
	}
	if c.failure != nil && clock().Sub(c.failedAt) < fontRetry {
		return nil, c.failure
	}
	f, err := c.load()
	if err != nil {
		c.failure, c.failedAt = err, clock()
		slog.Error("e-ink screens cannot load their fonts; trying again in a minute", "error", err)
		return nil, err
	}
	c.fonts, c.failure = f, nil
	return f, nil
}

// drawer finds the fonts or tells the screen pictures are unavailable, in
// which case it keeps what it shows and asks again later.
func (h *handler) drawer(w http.ResponseWriter, r *http.Request) (*eink.Fonts, bool) {
	f, err := fonts.get()
	if err != nil {
		h.logger.ErrorContext(r.Context(), "e-ink screens cannot draw", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "eink_unavailable", "pictures for e-ink screens cannot be drawn")
		return nil, false
	}
	return f, true
}

// devicePicture draws the board as it is now; its key, which the screen
// keeps as what it shows, travels in X-Content-Hash.
func (h *handler) devicePicture(w http.ResponseWriter, r *http.Request) {
	screen, ok := h.device(w, r)
	if !ok {
		return
	}
	f, ok := h.drawer(w, r)
	if !ok {
		return
	}
	now := h.store.Now()
	content, err := h.content(r.Context(), now, screen.Role, notice(r), f)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	picture := eink.Pack(content.draw(f, now))
	w.Header().Set("X-Content-Hash", content.key)
	writePicture(w, picture)
}

// screenContent is what a screen shows at a moment: its key, how to draw
// it, and when it changes by the clock alone.
type screenContent struct {
	key  string
	draw func(*eink.Fonts, time.Time) *image.Gray
	turn time.Time
	// ended is the key of the visitor page whose time is up, before any
	// notice; empty while it is on or once someone turned it off.
	ended string
}

// over tells whether shown, a key a screen reports, is the visitor page
// whose time is up, with or without the notice it may have carried.
func (c screenContent) over(shown string) bool {
	return c.ended != "" && (shown == c.ended+":bw" || shown == family.WithNotice(c.ended, hostNotice)+":bw")
}

// morningTurn is written at the bottom of the morning page.
var morningTurn = strconv.Itoa(family.MorningUntil) + ":00 后换回待办"

// content is what a screen of role shows at now (docs/specs/eink-screens.md
// and eink-screens-second-batch.md), with notice at its bottom left; while
// visitor mode is on, every role shows the visitor page instead. Its key
// goes by the words as f cuts them short on the picture, so that words past
// a “…” do not redraw a screen; without fonts, f is nil and the key goes by
// the whole words.
func (h *handler) content(ctx context.Context, now time.Time, role, notice string, f *eink.Fonts) (screenContent, error) {
	var content screenContent
	visitor, guests, err := h.store.ScreenVisitor(ctx)
	if err != nil {
		return screenContent{}, err
	}
	switch {
	case guests:
		content = visitorContent(visitor, notice)
	case role == family.RoleDoor:
		content, err = h.doorContent(ctx, now, notice, f)
	case role == family.RoleBaby:
		content, err = h.babyContent(ctx, notice, f)
	default:
		content, err = h.todoContent(ctx, now, notice, f)
	}
	if err != nil {
		return screenContent{}, err
	}
	content.key = family.WithNotice(content.key, notice)
	if !guests && !visitor.Until.IsZero() {
		content.ended = visitor.Key()
	}
	return content, nil
}

// todoContent is the morning page from MorningFrom until MorningUntil,
// which it gives way to the board at, and the board the rest of the day
// (docs/specs/eink-screens.md, “早上的今天一页”).
func (h *handler) todoContent(ctx context.Context, now time.Time, notice string, f *eink.Fonts) (screenContent, error) {
	todos, err := h.store.ScreenTodos(ctx)
	if err != nil {
		return screenContent{}, err
	}
	board := family.TodoBoard(todos, h.store.Today())
	if family.InMorning(now) {
		yesterday, err := h.store.ScreenYesterday(ctx)
		if err != nil {
			return screenContent{}, err
		}
		page := family.Morning(board, yesterday, h.store.Today())
		return screenContent{
			key: shownMorning(f, page).Key(),
			draw: func(f *eink.Fonts, at time.Time) *image.Gray {
				return f.Morning(morningPage(page), morningTurn, page.Pet, notice, at)
			},
			turn: time.Date(now.Year(), now.Month(), now.Day(), family.MorningUntil, 0, 0, 0, now.Location()),
		}, nil
	}
	return screenContent{
		key: shownBoard(f, board).Key(),
		draw: func(f *eink.Fonts, at time.Time) *image.Gray {
			return f.Board(rows(board), board.More, family.BoardEmpty, board.Pet, notice, at)
		},
	}, nil
}

// doorContent is the door board, which turns at DoorEvening while it is
// empty (docs/specs/eink-screens-second-batch.md, “玄关”).
func (h *handler) doorContent(ctx context.Context, now time.Time, notice string, f *eink.Fonts) (screenContent, error) {
	todos, err := h.store.ScreenTodos(ctx)
	if err != nil {
		return screenContent{}, err
	}
	door := family.DoorBoard(todos, h.store.Today(), now)
	shown := door
	shown.Board = shownBoard(f, door.Board)
	content := screenContent{
		key: shown.Key(),
		draw: func(f *eink.Fonts, at time.Time) *image.Gray {
			return f.Board(rows(door.Board), door.More, door.Empty, door.Pet, notice, at)
		},
	}
	if len(door.Rows) == 0 {
		content.turn = family.DoorTurn(now)
	}
	return content, nil
}

// babyContent is the baby page (docs/specs/eink-screens-second-batch.md,
// “宝宝的今天”).
func (h *handler) babyContent(ctx context.Context, notice string, f *eink.Fonts) (screenContent, error) {
	page, err := h.store.ScreenBaby(ctx)
	if err != nil {
		return screenContent{}, err
	}
	return screenContent{
		key: shownBaby(f, page).Key(),
		draw: func(f *eink.Fonts, at time.Time) *image.Gray {
			return f.Baby(babyPage(page), notice, at)
		},
	}, nil
}

// visitorContent is the visitor page every screen shows while visitor mode
// is on, whatever its role; at its end the screens go back by themselves
// (docs/specs/eink-visitor-mode.md).
func visitorContent(page family.VisitorPage, notice string) screenContent {
	return screenContent{
		key: page.Key(),
		draw: func(f *eink.Fonts, at time.Time) *image.Gray {
			return f.Visitor(eink.VisitorPage{SSID: page.SSID, Password: page.Password, QR: page.QR(),
				Until: page.Until.Format("15:04")}, notice, at)
		},
		turn: page.Until,
	}
}

// rows are a board's rows as the screen draws them.
func rows(board family.Board) []eink.Row {
	out := make([]eink.Row, len(board.Rows))
	for i, row := range board.Rows {
		out[i] = eink.Row{Text: row.Text, When: row.When, Urgent: row.Urgent}
	}
	return out
}

func morningPage(page family.MorningPage) eink.MorningPage {
	return eink.MorningPage{Date: page.Date, Weekday: page.Weekday, Term: page.Term,
		Lines: page.Lines, Urgent: page.Urgent, Yesterday: page.Yesterday}
}

func babyPage(page family.BabyPage) eink.BabyPage {
	return eink.BabyPage{Name: page.Name, Age: page.Age, Next: page.Next, Moment: page.Moment, Today: page.Today}
}

// shownBoard is board with its titles cut short where the picture cuts
// them, or board as it is when there are no fonts to measure with.
func shownBoard(f *eink.Fonts, board family.Board) family.Board {
	if f == nil {
		return board
	}
	cut := f.ShownRows(rows(board))
	board.Rows = slices.Clone(board.Rows)
	for i := range board.Rows {
		board.Rows[i].Text = cut[i].Text
	}
	return board
}

// shownMorning is page with its lines cut short where the picture cuts
// them, as shownBoard.
func shownMorning(f *eink.Fonts, page family.MorningPage) family.MorningPage {
	if f == nil {
		return page
	}
	cut := f.ShownMorning(morningPage(page))
	page.Lines, page.Yesterday = cut.Lines, cut.Yesterday
	return page
}

// shownBaby is page with its lines cut short where the picture cuts them,
// as shownBoard.
func shownBaby(f *eink.Fonts, page family.BabyPage) family.BabyPage {
	if f == nil {
		return page
	}
	cut := f.ShownBaby(babyPage(page))
	page.Name, page.Age, page.Next, page.Moment = cut.Name, cut.Age, cut.Next, cut.Moment
	return page
}

// deviceBar draws the offline bar with the time of this question, which the
// screen keeps for when it cannot reach the NAS.
func (h *handler) deviceBar(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.device(w, r); !ok {
		return
	}
	f, ok := h.drawer(w, r)
	if !ok {
		return
	}
	writePicture(w, eink.Pack(f.Bar(h.store.Now())))
}

func writePicture(w http.ResponseWriter, picture []byte) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(picture)))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(picture)
}

var (
	reportWord = regexp.MustCompile(`^[a-z]{1,12}$`)
	reportFail = regexp.MustCompile(`^[A-Za-z0-9:._-]{1,23}$`)
	reportFW   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,31}$`)
	reportHist = regexp.MustCompile(`^[A-Za-z0-9.-]{1,127}$`)
)

// deviceReport reads what a screen reports about itself. A malformed field
// is left out rather than failing the question (the spec's “上报字段”).
func deviceReport(query url.Values) family.ScreenReport {
	small := func(name string, low, high int) *int {
		value, err := strconv.Atoi(query.Get(name))
		if err != nil || value < low || value > high {
			return nil
		}
		return &value
	}
	flag := func(name string) *bool {
		switch query.Get(name) {
		case "0":
			return new(false)
		case "1":
			return new(true)
		}
		return nil
	}
	text := func(name string, pattern *regexp.Regexp) string {
		if value := query.Get(name); pattern.MatchString(value) {
			return value
		}
		return ""
	}
	report := family.ScreenReport{
		Battery: small("bat", 0, 100), Millivolt: small("mv", 0, 6000), RSSI: small("rssi", -127, 0),
		Charging: flag("chg"), USB: flag("usb"),
		Firmware: text("fw", reportFW), Wake: text("wake", reportWord), Reset: text("reset", reportWord),
		Fail: text("fail", reportFail), History: text("hist", reportHist),
	}
	if value, err := strconv.ParseInt(query.Get("awake_ms"), 10, 64); err == nil && value >= 0 && value < 1<<32 {
		report.AwakeMs = &value
	}
	return report
}
