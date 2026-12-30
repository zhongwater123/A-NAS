package media

import (
	"maps"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestParseNameReadsReleaseChineseAndCameraNames(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode nameMode
		want parsedName
	}{
		{"流浪地球2.2023.2160p.WEB-DL.H265", nameMovie, parsedName{Title: "流浪地球2", Year: 2023}},
		{"Inception (2010)", nameMovie, parsedName{Title: "Inception", Year: 2010}},
		{"1917", nameMovie, parsedName{Title: "1917"}},
		// A hyphen inside a title is not a release group.
		{"超凡蜘蛛侠2.The.Amazing.Spider-Man.2.2014", nameMovie, parsedName{Title: "超凡蜘蛛侠2 The Amazing Spider-Man 2", Year: 2014}},
		{"X-Men.2000.1080p.BluRay.x264-SPARKS", nameMovie, parsedName{Title: "X-Men", Year: 2000}},
		// A movies library ignores what looks like an episode marker.
		{"Ep 7 Return", nameMovie, parsedName{Title: "Ep 7 Return"}},
		{"movie", nameMovie, parsedName{}},
		{"Breaking.Bad.S01E02.720p.BluRay.x264", nameAuto, parsedName{Title: "Breaking Bad", Season: 1, HasSeason: true, Episode: 2, Marked: true}},
		{"Friends - S02E05 - The One With Five Steaks", nameAuto,
			parsedName{Title: "Friends", Season: 2, HasSeason: true, Episode: 5, EpisodeTitle: "The One With Five Steaks", Marked: true}},
		{"Show.Name.1x03", nameAuto, parsedName{Title: "Show Name", Season: 1, HasSeason: true, Episode: 3, Marked: true}},
		{"[字幕组] 繁花 第05集 1080p", nameAuto, parsedName{Title: "繁花", Episode: 5, Marked: true}},
		{"庆余年 第二季 第十二集", nameAuto, parsedName{Title: "庆余年", Season: 2, HasSeason: true, Episode: 12, Marked: true}},
		{"漫长的季节.EP03.2023.1080p", nameAuto, parsedName{Title: "漫长的季节", Episode: 3, Marked: true}},
		{"Rocky 2 Extended", nameAuto, parsedName{Title: "Rocky 2"}},
		{"VID_20240501_123456", nameAuto, parsedName{Title: "VID 20240501 123456", Camera: true}},
		{"家庭聚会 2024-05-01", nameAuto, parsedName{Title: "家庭聚会", Year: 2024, Camera: true}},
		// Only a shows library takes a bare number for an episode.
		{"01", nameAuto, parsedName{}},
		{"01", nameShow, parsedName{Episode: 1, Marked: true}},
		{"[05]", nameShow, parsedName{Episode: 5, Marked: true}},
		{"Concert 720", nameShow, parsedName{Title: "Concert 720"}},
	} {
		if got := parseName(tc.name, tc.mode); got != tc.want {
			t.Errorf("parseName(%q, %d) = %+v, want %+v", tc.name, tc.mode, got, tc.want)
		}
	}
}

// FuzzParseName reads any file name in every library mode without panicking
// (#223), as go-ptn does on the name in testdata.
func FuzzParseName(f *testing.F) {
	for _, name := range []string{"The.Show.S01E02.1080p", "[字幕组] 某剧 第05集", "01", "Movie (2019)", "IMG_0001", "S99E999999999999", ""} {
		f.Add(name)
	}
	f.Fuzz(func(t *testing.T, name string) {
		for _, mode := range []nameMode{nameMovie, nameAuto, nameShow} {
			_ = parseName(name, mode)
		}
	})
}

// A library of one kind takes every video for that kind; only a mixed one
// looks at names, folders and NFO files.
func TestALibrarysKindDecidesWhatItsVideosAre(t *testing.T) {
	for _, tc := range []struct {
		library LibraryKind
		name    string
		folder  string
		nfoRoot string
		want    TitleType
	}{
		{LibraryMovies, "Show.S01E02", "", "", TypeMovie},
		{LibraryShows, "Inception (2010)", "", "", TypeEpisode},
		{LibraryOther, "Inception (2010)", "", "", TypeOther},
		{LibraryMixed, "Show.S01E02", "", "movie", TypeEpisode},
		{LibraryMixed, "bonus", "", "episodedetails", TypeEpisode},
		{LibraryMixed, "Inception (2010)", "", "", TypeMovie},
		{LibraryMixed, "Inception", "Inception (2010)", "", TypeMovie},
		{LibraryMixed, "Inception", "", "movie", TypeMovie},
		{LibraryMixed, "Inception", "", "", TypeOther},
		{LibraryMixed, "家庭聚会 2024-05-01", "", "", TypeOther},
	} {
		if got, _ := kindOf(tc.library, tc.name, []string{tc.folder}, false, nfoFields{Root: tc.nfoRoot}); got != tc.want {
			t.Errorf("%+v: %s", tc, got)
		}
	}
}

func TestFolderNamesGiveTitlesAndSeasons(t *testing.T) {
	type titled struct {
		title string
		year  int
	}
	for name, want := range map[string]titled{
		"流浪地球2 (2023)": {"流浪地球2", 2023},
		"Breaking Bad": {"Breaking Bad", 0},
		"[4K] 沙丘 2021": {"沙丘", 2021},
		"1917":         {"1917", 0},
	} {
		if title, year := folderTitle(name); (titled{title, year}) != want {
			t.Errorf("folderTitle(%q) = %q, %d; want %+v", name, title, year, want)
		}
	}
	for name, want := range map[string]int{
		"Season 1": 1, "season.02": 2, "S03": 3, "第一季": 1, "第十二季": 12, "Specials": 0, "番外": 0,
		"漫长的季节": -1, "Season Finale Party": -1, "庆余年 第二季": -1,
	} {
		if season, ok := seasonOfFolder(name); ok != (want >= 0) || ok && season != want {
			t.Errorf("seasonOfFolder(%q) = %d, %v; want %d", name, season, ok, want)
		}
	}
}

func TestChineseNumbersAndSubtitleLanguages(t *testing.T) {
	for value, want := range map[string]int{"十": 10, "十二": 12, "二十": 20, "二十三": 23, "一百零五": 105, "07": 7, "两": 2, "百": 100, "几": 0} {
		if got := chineseNumber(value); got != want {
			t.Errorf("chineseNumber(%q) = %d, want %d", value, got, want)
		}
	}
	for marker, want := range map[string][2]string{
		".chs": {"zh-Hans", "简体中文"}, ".zh-CN": {"zh-Hans", "简体中文"}, ".cht": {"zh-Hant", "繁体中文"}, ".en.forced": {"en", "English"},
		" [eng]": {"en", "English"}, ".jpn": {"ja", "日本語"}, ".kor": {"ko", "한국어"}, ".双语": {"zh-Hans", "中英双语"}, ".v2": {}, "": {},
	} {
		if language, label := subtitleLanguage(marker); [2]string{language, label} != want {
			t.Errorf("subtitleLanguage(%q) = %q, %q; want %q", marker, language, label, want)
		}
	}
	subtitles := []externalSubtitle{{Label: "b"}, {Label: "a"}, {Language: "en"}, {Language: "zh-Hant"}, {Language: "zh-Hans"}}
	sortSubtitles(subtitles)
	if want := []externalSubtitle{{Language: "zh-Hans"}, {Language: "zh-Hant"}, {Language: "en"}, {Label: "a"}, {Label: "b"}}; !slices.Equal(subtitles, want) {
		t.Errorf("subtitles come in the order %+v, want %+v", subtitles, want)
	}
}

// The Web uploader imports sidecar-extensions.json as it is and matches a
// name's extension in lower case with its dot, as the scan does.
func TestTheSidecarListsHoldLowerCaseExtensions(t *testing.T) {
	for _, extension := range slices.AppendSeq(slices.Clone(imageExtensions), maps.Keys(subtitleExtensions)) {
		if !strings.HasPrefix(extension, ".") || extension != strings.ToLower(extension) {
			t.Errorf("sidecar-extensions.json has %q; want lower case with its dot", extension)
		}
	}
	if got := imageNames("poster", "folder"); !slices.Equal(got[:3], []string{"poster.jpg", "folder.jpg", "poster.jpeg"}) {
		t.Errorf("imageNames() = %v; want .jpg first, and each extension in order, then each stem", got)
	}
}

func TestNFOFilesProvideTitlesPlotsAndSets(t *testing.T) {
	gbk := "<?xml version=\"1.0\" encoding=\"GBK\"?><tvshow><title>\xb7\xb1\xbb\xa8</title>"
	for _, tc := range []struct {
		contents string
		want     nfoFields
	}{
		{`<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>
<movie>
  <title>流浪地球2</title>
  <originaltitle>The Wandering Earth II</originaltitle>
  <ratings><rating name="imdb"><value>6.9</value></rating><rating name="douban" default="true"><value>8.3</value></rating></ratings>
  <plot>太阳即将毁灭。</plot>
  <genre>科幻 / 冒险</genre>
  <genre>灾难</genre>
  <genre>科幻</genre>
  <premiered>2023-01-22</premiered>
  <set><name>流浪地球系列</name></set>
</movie>
https://www.themoviedb.org/movie/842675`, nfoFields{Root: "movie", Title: "流浪地球2", OriginalTitle: "The Wandering Earth II", Year: 2023,
			Plot: "太阳即将毁灭。", Genres: []string{"科幻", "冒险", "灾难"}, Rating: 8.3, Set: "流浪地球系列"}},
		// GBK-encoded NFO files declare their encoding.
		{gbk + "<year>2023</year><outline>short</outline><rating>7.5</rating><set>Plain set</set></tvshow>",
			nfoFields{Root: "tvshow", Title: "繁花", Year: 2023, Plot: "short", Rating: 7.5, Set: "Plain set"}},
		{"<episodedetails><year>0</year><aired>2011-04-17</aired><tagline>tag</tagline><rating>83</rating></episodedetails>",
			nfoFields{Root: "episodedetails", Year: 2011, Plot: "tag"}},
	} {
		document, err := parseNFO([]byte(tc.contents))
		got := nfoFields{Root: document.Root, Title: document.Title, OriginalTitle: document.OriginalTitle, Year: document.year(),
			Plot: document.plot(), Genres: document.genres(), Rating: document.rating(), Set: document.setName()}
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("NFO = %+v, %v\nwant %+v", got, err, tc.want)
		}
	}
	for _, contents := range []string{"https://www.themoviedb.org/movie/842675\n", "<html><title>404</title></html>"} {
		if _, err := parseNFO([]byte(contents)); err == nil {
			t.Errorf("%q was read as a document", contents)
		}
	}
}
