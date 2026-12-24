// Package eink is the e-ink screen outlet: when a screen redraws and when it
// asks again (docs/specs/eink-screens.md, “什么时候刷”). What a screen shows
// comes from the board; this package only compares picture keys and times.
package eink

import "time"

// Actions a screen is told to take.
const (
	ActionNone = "none"
	ActionFull = "full"
)

// Why a screen redraws or not; the screen logs it and settings show it.
const (
	ReasonBoot    = "开机"
	ReasonDirty   = "擦掉底条"
	ReasonPressed = "有人按了电源键"
	ReasonNight   = "夜里不刷"
	ReasonSame    = "内容没变"
	ReasonChanged = "内容变了"
)

const (
	// NightStart is the hour from which screens hold changes until morning.
	NightStart = 22
	// DayPoll is how often a battery screen asks during the day.
	DayPoll = 15 * time.Minute
	// Morning is the hour screens start redrawing again: 7:00 on the NAS's
	// clock, also on days the clock changes.
	Morning = 7
)

// Ask is one question from a screen.
type Ask struct {
	// Now is the NAS's local time; screens set their clocks from it.
	Now time.Time
	// Known is false when the NAS has no record of this screen yet.
	Known bool
	// Shown is the key of the picture on the screen; empty after power-on.
	Shown string
	// Current is the key of the picture the board gives now.
	Current string
	// Dirty is set when the screen pasted its own offline bar.
	Dirty bool
	// Pressed is set when someone pressed the power key.
	Pressed bool
	// Poll is how often this screen asks during the day; zero means DayPoll.
	Poll time.Duration
	// Turn is when the picture changes by the clock alone, such as the
	// morning page giving way to the board; zero for none. A screen due to
	// ask later than that asks then instead, also at night: the visitor page
	// says on the screen when it ends.
	Turn time.Time
	// Called is set when the screen was told to ask in the night, for a Turn.
	Called bool
	// Over is set while the screen still shows a page whose time is up: the
	// visitor page after visitor mode ended by itself.
	Over bool
}

// Decision is the answer to an Ask.
type Decision struct {
	Action string
	Reason string
	// NextAt is when the screen asks again, to the second.
	NextAt time.Time
}

// Decide answers a screen, in the order the spec gives: power-on, a pasted
// bar, a pressed key, night, unchanged, changed. Only the first three redraw
// at night, and a screen called for a Turn then or showing a page that is
// over; anything else waits for the morning. Such a screen is asked back a
// poll later, also when that is at night: it may not have got the picture,
// and would show the old one until the morning.
func Decide(ask Ask) Decision {
	poll := ask.Poll
	if poll <= 0 {
		poll = DayPoll
	}
	next := ask.Now.Add(poll).Truncate(time.Second)
	turned := ask.Shown != ask.Current && (ask.Over || quiet(ask.Now) && ask.Called)
	if morning := morningAfter(ask.Now); turned && next.After(morning) || !turned && (quiet(ask.Now) || quiet(next)) {
		next = morning
	}
	if ask.Turn.After(ask.Now) && ask.Turn.Before(next) {
		next = ask.Turn
	}
	decision := Decision{Action: ActionFull, NextAt: next}
	switch {
	case !ask.Known || ask.Shown == "":
		decision.Reason = ReasonBoot
	case ask.Dirty:
		decision.Reason = ReasonDirty
	case ask.Pressed:
		decision.Reason = ReasonPressed
	case quiet(ask.Now) && !turned:
		decision.Action, decision.Reason = ActionNone, ReasonNight
	case ask.Shown == ask.Current:
		decision.Action, decision.Reason = ActionNone, ReasonSame
	default:
		decision.Reason = ReasonChanged
	}
	return decision
}

// AtNight tells whether t falls in the night, when a screen asks only if it
// was called for a Turn.
func AtNight(t time.Time) bool { return quiet(t) }

// quiet tells whether t falls in the night, from NightStart until Morning.
func quiet(t time.Time) bool {
	return t.Hour() >= NightStart || t.Hour() < Morning
}

// morningAfter is the next Morning on the local clock: today's if it is
// still before it, otherwise tomorrow's. It is built from the date, not by
// adding hours to midnight, so a clock change in the night does not move it.
func morningAfter(t time.Time) time.Time {
	at := time.Date(t.Year(), t.Month(), t.Day(), Morning, 0, 0, 0, t.Location())
	if !at.After(t) {
		at = time.Date(t.Year(), t.Month(), t.Day()+1, Morning, 0, 0, 0, t.Location())
	}
	return at
}
