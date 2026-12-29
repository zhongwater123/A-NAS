// Package nameindex turns file and folder names, and what members search
// for, into the terms of the catalog's full-text name index (FTS4).
//
// SQLite's unicode61 tokenizer keeps a run of letters as one term, so it
// cannot find "体检" inside "入职体检报告": ideographs are written without
// spaces. Names are therefore indexed as the pairs of adjacent ideographs
// (bigrams) and each ideograph alone (unigrams); other letters and digits
// stay whole words. A query becomes the phrase of its own bigrams, which
// finds every name that holds it, plus names the caller then drops by
// checking the folded name itself.
package nameindex

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Fold is the form names and queries are compared in: NFKC folds
// full-width letters and digits and compatibility characters, then letters
// are lower-cased.
func Fold(text string) string {
	return strings.ToLower(norm.NFKC.String(text))
}

// Stem is a folded file name without its extension, so that "报告" matches
// "报告.pdf" exactly. Folders keep their whole name, and so do names whose
// last dot does not start a short run of ASCII letters and digits.
func Stem(folded string, folder bool) string {
	if folder {
		return folded
	}
	dot := strings.LastIndexByte(folded, '.')
	if dot <= 0 || dot == len(folded)-1 || len(folded)-dot-1 > 5 {
		return folded
	}
	for _, r := range folded[dot+1:] {
		if (r < '0' || r > '9') && (r < 'a' || r > 'z') {
			return folded
		}
	}
	return folded[:dot]
}

// han reports the ideographs indexed by character: the unified blocks with
// their extensions and the compatibility ideographs.
func han(r rune) bool {
	return r >= 0x3400 && r <= 0x4dbf || r >= 0x4e00 && r <= 0x9fff || r >= 0xf900 && r <= 0xfaff ||
		r >= 0x20000 && r <= 0x3134f
}

// word reports the other characters a term may hold: letters and digits.
// Everything else separates terms, as it does for unicode61, which follows
// Unicode 6.1: the letters added to the New Tai Lue and Vedic blocks since
// are separators to it, and a term that held one would leave an empty or
// stray term in the query. The files package checks every letter and digit
// against the tokenizer itself.
func word(r rune) bool {
	return (unicode.IsLetter(r) || unicode.IsDigit(r)) && !unicode.Is(newerThanUnicode61, r)
}

// newerThanUnicode61 are the letters and digits Go knows and unicode61
// splits on.
var newerThanUnicode61 = &unicode.RangeTable{R16: []unicode.Range16{
	{Lo: 0x19b0, Hi: 0x19c0, Stride: 1},
	{Lo: 0x19c8, Hi: 0x19c9, Stride: 1},
	{Lo: 0x1cf2, Hi: 0x1cf3, Stride: 1},
}}

// run is a maximal stretch of ideographs or of other letters and digits.
type run struct {
	text string
	han  bool
}

func runs(folded string) []run {
	var out []run
	start, kind := 0, 0 // 1: ideographs, 2: other letters and digits, 0: neither
	for i, r := range folded {
		k := 0
		switch {
		case han(r):
			k = 1
		case word(r):
			k = 2
		}
		if k == kind {
			continue
		}
		if kind != 0 {
			out = append(out, run{text: folded[start:i], han: kind == 1})
		}
		start, kind = i, k
	}
	if kind != 0 {
		out = append(out, run{text: folded[start:], han: kind == 1})
	}
	return out
}

// Terms are what a name is indexed under, each a space-separated list for
// one column. Bigrams holds every pair of adjacent ideographs (a lone
// ideograph stands for itself) and every other word; Unigrams holds each
// ideograph, so that a one-character query is answered from the index too.
type Terms struct {
	Bigrams  string
	Unigrams string
}

// IndexTerms returns the terms of a folded name.
func IndexTerms(folded string) Terms {
	var bigrams, unigrams []string
	for _, r := range runs(folded) {
		if !r.han {
			bigrams = append(bigrams, r.text)
			continue
		}
		chars := []rune(r.text)
		for _, c := range chars {
			unigrams = append(unigrams, string(c))
		}
		if len(chars) == 1 {
			bigrams = append(bigrams, r.text)
			continue
		}
		for i := 0; i+1 < len(chars); i++ {
			bigrams = append(bigrams, string(chars[i:i+2]))
		}
	}
	return Terms{Bigrams: strings.Join(bigrams, " "), Unigrams: strings.Join(unigrams, " ")}
}

// Match is the FTS4 expression that finds the candidates for a folded
// query, or "" when the query holds no letter, digit or ideograph. Every run
// of the query must match: a run of ideographs as the phrase of its
// bigrams, a single ideograph in the unigram column, a word as a whole word,
// except the query's last run, which matches as a prefix because the member
// may still be typing it.
//
// Candidates are checked against the folded name afterwards, so the
// expression may find more than the query asks for. It finds less in one
// case: a word matches only at the start of a word of the name ("img" finds
// "IMG_1.jpg" but not "MVIMG_1.jpg").
//
// Phrases name no column: FTS4 applies no column filter to a quoted phrase,
// and only the bigram column holds terms of two ideographs. Words do name
// theirs, so that a prefix cannot match the terms of another column.
func Match(foldedQuery string) string {
	all := runs(foldedQuery)
	parts := make([]string, 0, len(all))
	for i, r := range all {
		last := i == len(all)-1
		switch {
		case !r.han:
			part := "bigrams:" + r.text
			if last {
				part += "*"
			}
			parts = append(parts, part)
		case utf8.RuneCountInString(r.text) == 1:
			parts = append(parts, "unigrams:"+r.text)
		default:
			chars := []rune(r.text)
			pairs := make([]string, 0, len(chars)-1)
			for j := 0; j+1 < len(chars); j++ {
				pairs = append(pairs, string(chars[j:j+2]))
			}
			parts = append(parts, `"`+strings.Join(pairs, " ")+`"`)
		}
	}
	return strings.Join(parts, " ")
}
