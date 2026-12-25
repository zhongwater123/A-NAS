package family

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Visitor mode (docs/specs/eink-visitor-mode.md): an administrator saves
// the Wi-Fi guests may join; when guests come, someone turns visitor mode on
// in Settings and every screen shows that Wi-Fi as a QR code instead of what
// its role shows, until VisitorHours later or until it is turned off.

// VisitorHours is how long visitor mode stays on once turned on.
const VisitorHours = 4

// Visitor is visitor mode as Settings shows it. The password never leaves
// the family service, except drawn on the screens while visitor mode is on.
type Visitor struct {
	// SSID is the guests' Wi-Fi; empty until an administrator saves one.
	SSID string `json:"ssid"`
	// PasswordConfigured is false for an open network.
	PasswordConfigured bool `json:"passwordConfigured"`
	// Until is when visitor mode turns itself off; absent while it is off.
	Until *time.Time `json:"until,omitempty"`
}

// VisitorPage is what the screens show while visitor mode is on.
type VisitorPage struct {
	SSID, Password string
	Until          time.Time
	// Saved counts the times an administrator saved the guests' Wi-Fi, so
	// the page's key changes with the password without being made from it.
	Saved int64
}

// Key names the visitor page as Board.Key names a board. The password is
// left out: the key is shown and logged, and a short unsalted hash of a
// password could be guessed back. Saved stands for it instead.
func (p VisitorPage) Key() string {
	return pictureKey("visitor\n" + p.SSID + "\x1f" + strconv.FormatInt(p.Saved, 10) + "\x1f" + p.Until.Format("15:04"))
}

// QR is what the QR code says: the Wi-Fi network in the form phone cameras
// offer to join with one tap (WIFI:T:WPA;S:…;P:…;;).
func (p VisitorPage) QR() string {
	if p.Password == "" {
		return "WIFI:T:nopass;S:" + qrEscape(p.SSID) + ";;"
	}
	return "WIFI:T:WPA;S:" + qrEscape(p.SSID) + ";P:" + qrEscape(p.Password) + ";;"
}

// qrEscape escapes the characters the Wi-Fi QR form gives a meaning.
func qrEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `;`, `\;`, `,`, `\,`, `:`, `\:`, `"`, `\"`).Replace(s)
}

// validVisitorWiFi accepts an SSID of 1–32 bytes without control characters
// and a password that is empty (an open network) or 8–63 printable ASCII
// characters, as WPA2 takes them.
func validVisitorWiFi(ssid, password string) bool {
	if strings.TrimSpace(ssid) == "" || len(ssid) > 32 || !utf8.ValidString(ssid) || strings.ContainsFunc(ssid, unicode.IsControl) {
		return false
	}
	if password == "" {
		return true
	}
	if len(password) < 8 || len(password) > 63 {
		return false
	}
	for _, c := range password {
		if c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

// VisitorState is visitor mode as it stands.
func (s *Store) VisitorState(ctx context.Context) (Visitor, error) {
	page, _, err := s.visitor(ctx, s.db)
	if errors.Is(err, sql.ErrNoRows) {
		return Visitor{}, nil
	}
	if err != nil {
		return Visitor{}, err
	}
	return s.visitorState(page), nil
}

// SetVisitorWiFi saves the guests' Wi-Fi. A nil password keeps the saved
// one; an empty one makes the network open. A Wi-Fi validVisitorWiFi refuses
// is ErrInvalid. Changing it while visitor mode is on redraws the screens.
func (s *Store) SetVisitorWiFi(ctx context.Context, ssid string, password *string) (Visitor, error) {
	var state Visitor
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		page, _, err := s.visitor(ctx, tx)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if password != nil {
			page.Password = *password
		}
		page.SSID = ssid
		if !validVisitorWiFi(page.SSID, page.Password) {
			return ErrInvalid
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO eink_visitor(id, ssid, password, saved, changed_at) VALUES (1, ?, ?, 1, ?)
ON CONFLICT(id) DO UPDATE SET ssid = excluded.ssid, password = excluded.password, saved = eink_visitor.saved + 1,
    changed_at = excluded.changed_at`,
			page.SSID, page.Password, formatTime(s.now())); err != nil {
			return err
		}
		updated, _, err := s.visitor(ctx, tx)
		state = s.visitorState(updated)
		return err
	})
	return state, err
}

// OpenVisitor turns visitor mode on for VisitorHours from now, or off.
// Turning it on before an administrator saved the guests' Wi-Fi is
// ErrInvalid.
func (s *Store) OpenVisitor(ctx context.Context, on bool) (Visitor, error) {
	var state Visitor
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		_, _, err := s.visitor(ctx, tx)
		if errors.Is(err, sql.ErrNoRows) {
			if on {
				return ErrInvalid
			}
			return nil
		}
		if err != nil {
			return err
		}
		var until any
		if on {
			until = formatTime(s.now().Add(VisitorHours * time.Hour))
		}
		if _, err := tx.ExecContext(ctx, "UPDATE eink_visitor SET until = ?, changed_at = ? WHERE id = 1",
			until, formatTime(s.now())); err != nil {
			return err
		}
		updated, _, err := s.visitor(ctx, tx)
		state = s.visitorState(updated)
		return err
	})
	return state, err
}

// ScreenVisitor is the visitor page while visitor mode is on; on is false
// otherwise, also once its time is up.
func (s *Store) ScreenVisitor(ctx context.Context) (page VisitorPage, on bool, err error) {
	page, on, err = s.visitor(ctx, s.db)
	if errors.Is(err, sql.ErrNoRows) {
		return VisitorPage{}, false, nil
	}
	return page, on, err
}

// visitor reads the saved Wi-Fi and when visitor mode ends; on tells whether
// that is still ahead. Before anything is saved it is sql.ErrNoRows.
func (s *Store) visitor(ctx context.Context, q queryer) (VisitorPage, bool, error) {
	var page VisitorPage
	var until sql.NullString
	rows, err := q.QueryContext(ctx, "SELECT ssid, password, saved, until FROM eink_visitor WHERE id = 1")
	if err != nil {
		return page, false, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return page, false, err
		}
		return page, false, sql.ErrNoRows
	}
	if err := rows.Scan(&page.SSID, &page.Password, &page.Saved, &until); err != nil {
		return page, false, err
	}
	if until.Valid {
		// Stored in UTC; the screens and the page read it on the NAS clock.
		page.Until = parseTime(until.String).In(s.now().Location())
	}
	return page, until.Valid && page.Until.After(s.now()), rows.Err()
}

func (s *Store) visitorState(page VisitorPage) Visitor {
	state := Visitor{SSID: page.SSID, PasswordConfigured: page.Password != ""}
	if !page.Until.IsZero() && page.Until.After(s.now()) {
		until := page.Until
		state.Until = &until
	}
	return state
}
