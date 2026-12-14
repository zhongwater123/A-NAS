package nameindex

import "testing"

func TestIndexTermsCutIdeographsIntoPairsAndKeepWords(t *testing.T) {
	for _, c := range []struct{ name, bigrams, unigrams string }{
		{"入职体检报告.pdf", "入职 职体 体检 检报 报告 pdf", "入 职 体 检 报 告"},
		{"img_20240508_鱼.jpg", "img 20240508 鱼 jpg", "鱼"},
		{"café menü", "café menü", ""},
		{"東京タワー", "東京 タワー", "東 京"},
		{"---", "", ""},
	} {
		got := IndexTerms(Fold(c.name))
		if got.Bigrams != c.bigrams || got.Unigrams != c.unigrams {
			t.Errorf("IndexTerms(%q) = %+v, want %q / %q", c.name, got, c.bigrams, c.unigrams)
		}
	}
}

func TestMatchAsksForEveryRunAndTheLastWordAsAPrefix(t *testing.T) {
	for query, want := range map[string]string{
		"体检报告":     `"体检 检报 报告"`,
		"体":        "unigrams:体",
		"IMG_2024": "bigrams:img bigrams:2024*",
		"合同 2024":  `"合同" bigrams:2024*`,
		"体检 王":     `"体检" unigrams:王`,
		`"a" OR *`: "bigrams:a bigrams:or*",
		"._-":      "",
	} {
		if got := Match(Fold(query)); got != want {
			t.Errorf("Match(%q) = %q, want %q", query, got, want)
		}
	}
}

func TestFoldAndStem(t *testing.T) {
	if got := Fold("ＩＭＧ＿２０２４"); got != "img_2024" {
		t.Errorf("Fold = %q", got)
	}
	for _, c := range []struct {
		name   string
		folder bool
		want   string
	}{
		{"报告.pdf", false, "报告"},
		{"报告.pdf", true, "报告.pdf"},
		{".bashrc", false, ".bashrc"},
		{"archive.tar.gz", false, "archive.tar"},
		{"v1.2 说明", false, "v1.2 说明"},
		{"名字.", false, "名字."},
		{"数据.backup", false, "数据.backup"},
	} {
		if got := Stem(c.name, c.folder); got != c.want {
			t.Errorf("Stem(%q, %v) = %q, want %q", c.name, c.folder, got, c.want)
		}
	}
}
