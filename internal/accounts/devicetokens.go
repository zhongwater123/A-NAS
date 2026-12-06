package accounts

import (
	"context"
	"time"
)

// deviceTokenAttempts is the name refused e-ink screen tokens count under.
// They count by the sign-in rules (five in a row, then waits from 30 seconds
// doubling up to 15 minutes, an IPv6 client's /64, forgotten a day after the
// last) but in counters of their own, Service.deviceTokens: unlike an agent
// token, which runs beside its member's browser, a screen is another device,
// and behind one address (a second router's NAT, one /64) a removed screen
// still asking must not make the family's sign-ins wait, nor a mistyped
// password the screens. The family service keeps the screens and decides
// whether a token belongs to one; the Product Service reports here how that
// went (ADR 0042).
const deviceTokenAttempts = "\x00device token"

// DeviceTokenWait is how long the client (WithClientOrigin) must still wait
// before it may present a device token, or zero.
func (s *Service) DeviceTokenWait(ctx context.Context) time.Duration {
	return s.deviceTokens.wait(s.now(), originFrom(ctx).throttleClient(), deviceTokenAttempts)
}

// DeviceTokenRefused counts a device token the family service refused.
func (s *Service) DeviceTokenRefused(ctx context.Context) {
	s.deviceTokens.failed(s.now(), originFrom(ctx).throttleClient(), deviceTokenAttempts)
}

// DeviceTokenAccepted forgets the client's refused device tokens.
func (s *Service) DeviceTokenAccepted(ctx context.Context) {
	s.deviceTokens.succeeded(originFrom(ctx).throttleClient(), deviceTokenAttempts)
}
