package domain

import (
	"cmp"
	_ "embed"
	"encoding/json"
	"math"
	"slices"
	"strings"
)

// The cut page's three ways to look for another picture of a shot
// (docs/specs/venus-candidate-tags.md): those most like it, those of a tag,
// and those most like a text. Which of the work's pictures each way shows and
// in what order is here, pure: what the photo library found, the scores the
// model gave and which videos can still be used are handed in.

// The words behind the tags. The page reads the same file
// (web/src/videocut/lib/tags.ts).
//
//go:embed venustags.json
var venusTagsJSON []byte

// VenusTagWords are a tag's name, the phrases searched for to find its
// pictures, and the other words for the same thing: a search for one of those
// is a search for the tag.
type VenusTagWords struct {
	Name     string   `json:"name"`
	Phrases  []string `json:"phrases"`
	Synonyms []string `json:"synonyms"`
}

var venusTagWords = func() (words struct {
	Best string          `json:"best"`
	Tags []VenusTagWords `json:"tags"`
}) {
	if err := json.Unmarshal(venusTagsJSON, &words); err != nil {
		panic("venustags.json: " + err.Error())
	}
	return words
}()

const (
	// VenusBestScore is the least score of 精选's pictures.
	VenusBestScore = 7.0
	// VenusFreshVideos is how many videos the film does not use a tag needs
	// to be shown.
	VenusFreshVideos = 3
	// VenusFirstTags is how many tags show beside 精选 before 更多.
	VenusFirstTags = 4
	// VenusProjectVideos is how many videos a project holds, and so the most
	// a tag offers, one picture of each.
	VenusProjectVideos = 200
)

var (
	// venusPinnedTags are among the first shown once more than
	// VenusFreshVideos videos have them.
	venusPinnedTags = []string{"人物", "美食"}
	// venusTwinTags are of much the same pictures: only the larger shows.
	venusTwinTags = [][2]string{{"雪山", "山"}, {"海", "湖"}}
)

// VenusTagPhrases are all the phrases, each once: what is searched for.
func VenusTagPhrases() []string {
	var out []string
	for _, tag := range venusTagWords.Tags {
		for _, phrase := range tag.Phrases {
			if !slices.Contains(out, phrase) {
				out = append(out, phrase)
			}
		}
	}
	return out
}

// VenusTagsVersion changes with the phrases behind the tags: tags kept under
// another are made again.
func VenusTagsVersion() string {
	var parts []string
	for _, tag := range venusTagWords.Tags {
		parts = append(parts, tag.Name+"="+strings.Join(tag.Phrases, ","))
	}
	return "venus-tags/v1;" + strings.Join(parts, ";")
}

// VenusTagOf is the tag text names, by its name or a synonym and nothing
// else; false for any other text, which is searched for as it is.
func VenusTagOf(text string) (string, bool) {
	text = strings.TrimSpace(text)
	if text == venusTagWords.Best {
		return text, true
	}
	for _, tag := range venusTagWords.Tags {
		if text == tag.Name || slices.Contains(tag.Synonyms, text) {
			return tag.Name, true
		}
	}
	return "", false
}

// VenusBestTag reports whether tag is 精选, which goes by the scores alone.
func VenusBestTag(tag string) bool { return tag == venusTagWords.Best }

// VenusTagHit is a beat that shows what a tag is of: how like it is, and the
// second of its video that is most like it.
type VenusTagHit struct {
	Beat  string  `json:"beat"`
	Score float64 `json:"score"`
	At    float64 `json:"at"`
}

// VenusTagHits are the beats of each tag, by its name, those most like it
// first: the ones a phrase of it finds by their picture alone, on the lines
// searching has. found are the windows of the phrases that passed the
// search's gate; one that did not is not in it.
func VenusTagHits(input VenusSearchInput, found map[string][]VenusWindowHit) map[string][]VenusTagHit {
	of := map[string][]SearchBeat{}
	for phrase, windows := range found {
		of[phrase] = slices.DeleteFunc(SearchFootage(input, windows), func(b SearchBeat) bool {
			b.Undescribed = true // its words are not looked at
			return b.Visual == nil || !b.KeepSegment()
		})
	}
	hits := map[string][]VenusTagHit{}
	for _, tag := range venusTagWords.Tags {
		best := map[string]VenusTagHit{}
		for _, phrase := range tag.Phrases {
			for _, b := range of[phrase] {
				if was, ok := best[b.Beat]; !ok || *b.Visual > was.Score {
					best[b.Beat] = VenusTagHit{Beat: b.Beat, Score: *b.Visual, At: b.At}
				}
			}
		}
		if len(best) == 0 {
			continue
		}
		list := make([]VenusTagHit, 0, len(best))
		for _, hit := range best {
			list = append(list, hit)
		}
		slices.SortFunc(list, func(a, b VenusTagHit) int {
			return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(a.Beat, b.Beat))
		})
		hits[tag.Name] = list
	}
	return hits
}

// VenusFootage is the footage of a film's work as the cut page may offer it.
type VenusFootage struct {
	In   VenusFillInput
	Film VenusTimeline
	// Usable are the videos that can be put in now.
	Usable map[string]bool
	// Scores are the model's of the pictures, by beat; nil in a work whose
	// pictures it did not score. Repeats are the beats it found to show what
	// another shows.
	Scores  map[string]float64
	Repeats map[string]bool
	// Means are the beats' mean window vectors, as many as are known.
	Means map[string][]float32
}

// venusOffer is a beat that may be offered, with what it is ranked by.
type venusOffer struct {
	clip    venusClip
	playing bool // the film plays this very beat
	group   int  // the lower come first, before all else
	used    bool // the film plays its video
	fitted  bool // another orientation than the film's
	score   float64
	like    float64
	at      *float64
}

// compareVenusOffers is the order the offers show in; equal ones are left as
// they were shot.
func compareVenusOffers(a, b venusOffer) int {
	last := func(x, y bool) int {
		switch {
		case x == y:
			return 0
		case x:
			return 1
		}
		return -1
	}
	return cmp.Or(a.group-b.group, last(a.used, b.used), last(a.fitted, b.fitted), cmp.Compare(b.score, a.score), cmp.Compare(b.like, a.like))
}

// onePerVideo is offers in order, one of each video: its first, a beat the
// film plays only where the video has no other.
func onePerVideo(offers []venusOffer) []venusOffer {
	slices.SortStableFunc(offers, func(a, b venusOffer) int {
		return cmp.Or(compareVenusOffers(a, b), a.clip.order-b.clip.order)
	})
	at := map[string]int{}
	var out []venusOffer
	for _, offer := range offers {
		i, seen := at[offer.clip.video]
		switch {
		case !seen:
			at[offer.clip.video] = len(out)
			out = append(out, offer)
		case out[i].playing && !offer.playing:
			out[i] = offer
		}
	}
	slices.SortStableFunc(out, func(a, b venusOffer) int {
		return cmp.Or(compareVenusOffers(a, b), a.clip.order-b.clip.order)
	})
	return out
}

// offers are the beats usable for slot, or for no slot in particular (0):
// not of the slot's own video, nor deleted from it.
func (f *VenusFootage) offers(slot int, take func(*venusOffer) bool) []venusOffer {
	own := ""
	var blocked []string
	if i := slot - 1; i >= 0 && i < len(f.Film.Shots) {
		own = f.Film.Shots[i].AssetID
		if i < len(f.Film.Blocked) {
			blocked = f.Film.Blocked[i]
		}
	}
	playing, used := inFilm(f.Film.Shots), map[string]bool{}
	for _, shot := range f.Film.Shots {
		used[shot.AssetID] = true
	}
	clips, _ := venusClips(f.In)
	var out []venusOffer
	for _, clip := range clips {
		if clip.video == own || !f.Usable[clip.video] || slices.Contains(blocked, clip.beat) {
			continue
		}
		offer := venusOffer{clip: clip, playing: playing[clip.beat], used: used[clip.video], fitted: f.In.fitted(clip.video)}
		if take(&offer) {
			out = append(out, offer)
		}
	}
	return out
}

// tagged are the pictures of tag for slot (0 for none in particular), one of
// each video: the videos the film does not use first, then those of its
// orientation, the best scored, and the most like the tag. A repeat is in
// none.
func (f *VenusFootage) tagged(slot int, tag string, hits map[string][]VenusTagHit) []venusOffer {
	best := VenusBestTag(tag)
	of := make(map[string]VenusTagHit, len(hits[tag]))
	for _, hit := range hits[tag] {
		of[hit.Beat] = hit
	}
	return onePerVideo(f.offers(slot, func(offer *venusOffer) bool {
		beat := offer.clip.beat
		score, scored := f.Scores[beat]
		offer.score = -1 // after every one with a score
		if scored {
			offer.score = score
		}
		if f.Repeats[beat] {
			return false
		}
		if best {
			return scored && score >= VenusBestScore
		}
		hit, ok := of[beat]
		if ok {
			offer.like, offer.at = hit.Score, &hit.At
		}
		return ok
	}))
}

// VenusFootageTag is a tag as the page shows it: how many videos have its pictures,
// and whether it shows before 更多.
type VenusFootageTag struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
	First bool   `json:"first"`
}

// VenusFootageTags are the tags a page shows of a work. Pending: they are being made
// and those here, 精选 alone, are not all yet.
type VenusFootageTags struct {
	Pending bool              `json:"pending"`
	Items   []VenusFootageTag `json:"items"`
}

// Tags are the tags to show (docs/specs/venus-candidate-tags.md,
// 有哪些标签): 精选, then those with the most videos first, the first
// VenusFirstTags of them with every pinned one among them. The slot adjusted
// makes no difference, so that turning to another moves none.
func (f *VenusFootage) Tags(hits map[string][]VenusTagHit) []VenusFootageTag {
	type row struct {
		VenusFootageTag
		pinned bool
	}
	count := func(name string) (row, bool) {
		videos, fresh := 0, 0
		for _, offer := range f.tagged(0, name, hits) {
			videos++
			if !offer.used {
				fresh++
			}
		}
		pinned := slices.Contains(venusPinnedTags, name) && videos > VenusFreshVideos
		return row{VenusFootageTag{Name: name, Count: videos}, pinned}, pinned || fresh >= VenusFreshVideos
	}
	out := []VenusFootageTag{}
	if best, ok := count(venusTagWords.Best); ok {
		best.First = true
		out = append(out, best.VenusFootageTag)
	}
	var rows []row
	for _, tag := range venusTagWords.Tags {
		if r, ok := count(tag.Name); ok {
			rows = append(rows, r)
		}
	}
	for _, twins := range venusTwinTags {
		a := slices.IndexFunc(rows, func(r row) bool { return r.Name == twins[0] })
		b := slices.IndexFunc(rows, func(r row) bool { return r.Name == twins[1] })
		switch {
		case a < 0 || b < 0:
		case rows[b].Count > rows[a].Count:
			rows = slices.Delete(rows, a, a+1)
		default:
			rows = slices.Delete(rows, b, b+1)
		}
	}
	most := func(a, b row) int { return b.Count - a.Count }
	slices.SortStableFunc(rows, most)
	left := VenusFirstTags
	for _, r := range rows {
		if r.pinned {
			left--
		}
	}
	for i := range rows {
		if rows[i].First = rows[i].pinned; !rows[i].pinned && left > 0 {
			rows[i].First = true
			left--
		}
	}
	for _, first := range []bool{true, false} {
		for _, r := range rows {
			if r.First == first {
				out = append(out, r.VenusFootageTag)
			}
		}
	}
	return out
}

// Tagged are the pictures of tag that slot may take, all of them.
func (f *VenusFootage) Tagged(slot int, tag string, hits map[string][]VenusTagHit) []VenusCandidate {
	return f.candidates(slot, f.tagged(slot, tag, hits))
}

// Alike are the pictures most like slot's own, at most VenusMaxCandidates of
// them: the good pictures the film does not play first, and within them the
// videos it does not use, those of its orientation, and the most alike.
// False when how alike they are is not known.
func (f *VenusFootage) Alike(slot int) ([]VenusCandidate, bool) {
	base := f.Means[f.beatPlayed(slot)]
	if _, ok := likeness(base, base); !ok {
		return nil, false
	}
	good := f.Film.goodFirst()
	offers := onePerVideo(f.offers(slot, func(offer *venusOffer) bool {
		beat := offer.clip.beat
		if offer.group = good(beat); offer.group > 0 && f.Scores != nil {
			if _, scored := f.Scores[beat]; !scored {
				offer.group++
			}
		}
		like, ok := likeness(base, f.Means[beat])
		if offer.like = like; !ok {
			offer.like = -2 // after every one that can be compared
		}
		return true
	}))
	return f.candidates(slot, offers[:min(len(offers), VenusMaxCandidates)]), true
}

// beatPlayed is the beat whose picture slot shows: its shot's own while the
// shot plays its key frame, else the one at the middle of what it plays, as
// after its in point was moved.
func (f *VenusFootage) beatPlayed(slot int) string {
	if slot < 1 || slot > len(f.Film.Shots) {
		return ""
	}
	shot := f.Film.Shots[slot-1]
	clips, byBeat := venusClips(f.In)
	if clip, ok := byBeat[shot.Beat]; ok && shot.From <= clip.seen && clip.seen <= shot.To {
		return shot.Beat
	}
	middle := (shot.From + shot.To) / 2
	for _, clip := range clips {
		if clip.video == shot.AssetID && clip.start <= middle && middle < clip.end {
			return clip.beat
		}
	}
	return shot.Beat
}

// likeness is the cosine of two vectors; false when they have none.
func likeness(a, b []float32) (float64, bool) {
	if len(a) == 0 || len(a) != len(b) {
		return 0, false
	}
	var ab, aa, bb float64
	for i := range a {
		x, y := float64(a[i]), float64(b[i])
		ab, aa, bb = ab+x*y, aa+x*x, bb+y*y
	}
	cos := ab / math.Sqrt(aa*bb)
	return cos, !math.IsNaN(cos) && !math.IsInf(cos, 0)
}

// candidates are offers as slot would play them: around the frame a tag was
// found at, else as an edit takes the beat, clear of the film's other shots
// where it can be.
func (f *VenusFootage) candidates(slot int, offers []venusOffer) []VenusCandidate {
	items := make([]VenusCandidate, 0, len(offers))
	if slot < 1 || slot > len(f.Film.Shots) {
		return items
	}
	shot, sources := f.Film.Shots[slot-1], SourcesOf(f.In)
	for _, offer := range offers {
		video := f.In.Videos[offer.clip.video]
		item := VenusCandidate{Beat: offer.clip.beat, AssetID: offer.clip.video, Fitted: offer.fitted, TakenAt: video.TakenAt}
		if offer.at != nil {
			at := venusRound3(min(max(*offer.at, 0), video.Duration))
			item.At = &at
			item.From, item.To, _ = venusTake(video.Duration, at, shot.End-shot.Start)
		} else {
			source, ok := sources.Beat(offer.clip.beat)
			if !ok {
				continue
			}
			taken := f.Film.clearOfOthers(slot-1, f.Film.fromSource(shot, f.Film.centred(source)))
			item.From, item.To = taken.From, taken.To
		}
		item.Duration = venusRound3(item.To - item.From)
		items = append(items, item)
	}
	return items
}
