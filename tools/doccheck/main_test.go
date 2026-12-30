package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestNormalizeLinkTarget(t *testing.T) {
	tests := map[string]string{
		"guide.md#start":              "guide.md",
		"<a path/guide.md#start>":     "a path/guide.md",
		"guide.md \"optional title\"": "guide.md",
		"#local":                      "",
	}

	for input, want := range tests {
		if got := normalizeLinkTarget(input); got != want {
			t.Errorf("normalizeLinkTarget(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestValidateDocumentationSkipsDependenciesAndOtherCheckouts(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/specs/music.md":                           "# 音乐\n\n状态：implemented（尚未合并）\n",
		"web/node_modules/dependency/README.md":         "尚未部署\n",
		"internal/webui/dist/generated.md":              "尚未部署\n",
		".claude/worktrees/other-branch/docs/broken.md": "尚未部署\n",
	})

	problems, files := validateDocumentation(root)
	if files != len(requiredDocuments)+1 {
		t.Fatalf("validateDocumentation() counted %d Markdown files, want %d", files, len(requiredDocuments)+1)
	}
	assertProblems(t, problems, []string{"docs/specs/music.md:3 says 未合并"})
}

func TestValidateDocumentationCapsCurrentSize(t *testing.T) {
	header := "# 当前状态\n\n更新时间：2026-10-23\n" + waitingSection + "\n- 已部署：`80b602275b86`\n\n"
	for size, wantProblem := range map[int]bool{currentMaxBytes: false, currentMaxBytes + 1: true} {
		root := t.TempDir()
		writeRequiredDocuments(t, root)
		writeDocuments(t, root, map[string]string{currentDocument: header + strings.Repeat("x", size-len(header))})

		var want []string
		if wantProblem {
			want = []string{fmt.Sprintf("%s is %d bytes, over the %d-byte cap", currentDocument, currentMaxBytes+1, currentMaxBytes)}
		}
		assertProblems(t, validateDocumentationProblems(root), want)
	}
}

func TestValidateDocumentationKeepsMergeAndDeployStatusInCurrent(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		currentDocument:                 "# 当前状态\n\n更新时间：2026-10-23\n\n- 已部署：`80b602275b86`\n\n## 已合并尚未部署\n\n运行 scripts/undeployed.sh。\n" + waitingSection,
		acceptanceRunbook:               "# 验收\n\n状态：draft\n\n待合并的修复部署后再验收：[快照](../investigations/2026-10-21-snapshots.md)。\n",
		investigationIndex:              "- [2026-10-21：快照](2026-10-21-snapshots.md)\n",
		"docs/specs/music.md":           "# 音乐\n\n状态：implemented（尚未合并）\n",
		"docs/adr/0023-share-copies.md": "# 0023\n\n状态：proposed（待合并评审，尚未部署）\n",
		"docs/adr/README.md":            "- [0023：分享](0023-share-copies.md)（proposed）\n",
		"docs/research/upstream.md":     "上游 PR 在 2026-10-16 查看时仍开着。\n",
		"docs/specs/photo-people.md": "# 人物\n\n状态：draft\n\n" +
			"相册列出待合并的人物建议。<!-- doccheck: not a status -->\n" +
			"部署进度见[当前状态](../status/CURRENT.md#已合并尚未部署)。\n",
		"docs/investigations/2026-10-21-snapshots.md": "# 快照\n\n状态：fixed（修复未部署）\n\n## 时间线\n\n" +
			"- Docker 与容器代理从未部署。\n" +
			"- 项目状态一直标记“Experimental NAS 未部署”（见旧版 README）。\n",
		"docs/architecture/photo-library.md": "13. 人物与宠物（已合并，未部署）。\n" +
			"14. 视频（[进度](../status/CURRENT.md)）当时未部署。\n",
		"docs/research/labels.md": "已发布，未部署的只有 beta (beta 未部署)。\n" +
			"（见（旧版）未部署）\n" +
			"Status: fixed, 未部署\n" +
			"（旧版）之后未部署，(另见（附录）) 也未部署。\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/specs/music.md:3 says 未合并",
		"docs/adr/0023-share-copies.md:3 says 待合并",
		"docs/investigations/2026-10-21-snapshots.md:3 says 未部署",
		"docs/architecture/photo-library.md:1 says 未部署",
		"docs/research/labels.md:1 says 未部署",
		"docs/research/labels.md:2 says 未部署",
		"docs/research/labels.md:3 says 未部署",
	})
}

func TestValidateDocumentationNamesOneDeployedCommit(t *testing.T) {
	header := "# 当前状态\n\n更新时间：2026-10-27\n\n"
	tests := map[string]struct {
		body string
		want []string
	}{
		"one commit": {body: "- 已部署：`80b602275b86`（PR #250 的合并提交，2026-10-26 安装）\n- 已合并、尚未部署的 PR 由 scripts/undeployed.sh 列出。\n"},
		"none":       {body: "- 主干 `80b602275b86`\n", want: []string{"needs exactly one line starting with - 已部署：`<commit>`, found 0"}},
		"two": {
			body: "- 已部署：`80b602275b86`\n- 已部署：`bb1ec71bff65`\n",
			want: []string{"needs exactly one line starting with - 已部署：`<commit>`, found 2"},
		},
		"no commit": {body: "- 已部署：主干最新\n", want: []string{currentDocument + ":5: write the deployed commit as - 已部署：`<commit>`"}},
		"hand list": {
			body: "- 已部署：`80b602275b86`\n" +
				"- 已合并、尚未部署：[#245](https://github.com/zhongwater123/A-NAS/pull/245)，随下一次部署。\n" +
				"- #203 的语音处理合并后也不部署，缺密钥。\n" +
				"- 未部署的 #141 只是评估。<!-- doccheck: not a status -->\n",
			want: []string{currentDocument + ":6 lists undeployed pull requests by hand"},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, map[string]string{currentDocument: header + test.body + waitingSection})
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

func TestValidateDocumentationKeepsNextStepsToWhatIsLeft(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		currentDocument: "# 当前状态\n\n更新时间：2026-11-18\n\n## 实验 NAS 上运行什么\n\n" +
			"- 已部署：`c738affa140b`；相册排序从索引读，2026-11-10 已部署（#411）。\n\n" +
			"## 下一步\n\n" +
			"1. 按[已部署功能的实机验收手册](../runbooks/accept.md)逐模块核对。\n" +
			"2. 向量索引：2026-11-10 已部署（#411）；按手册核对。\n" +
			"3. 家庭中心 M2：认领、隐藏；数据修复已随 `61744597719c` 部署。\n" +
			"- 核对已部署的容器有没有日志上限。<!-- doccheck: not a status -->\n" +
			"4. " + strings.Repeat("长", nextStepMaxRunes-2) + "[链接](../specs/" + strings.Repeat("x", 200) + ".md)\n" +
			"5. " + strings.Repeat("长", nextStepMaxRunes-1) + "[链接](../specs/long.md)\n" +
			"\n这一段不是条目，" + strings.Repeat("长", nextStepMaxRunes) + "。\n" +
			"\n## 备注\n\n- 这里可以写已部署。\n" + waitingSection,
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		currentDocument + ":12: a next step says 已部署",
		currentDocument + ":13: a next step says 已随 `61744597719c` 部署",
		fmt.Sprintf("%s:16: a next step is %d characters without its link targets, over %d", currentDocument, nextStepMaxRunes+1, nextStepMaxRunes),
	})
}

func TestValidateDocumentationChainsStatusSnapshots(t *testing.T) {
	current := "# 当前状态\n\n更新时间：2026-11-18\n\n- 已部署：`c738affa140b`，软件包\n" + waitingSection
	snapshot := func(deployed, next string) string {
		return "# 状态快照\n\n本页是历史快照，现状见[当前状态](CURRENT.md)。\n\n下一次部署：`" + next + "`\n\n" +
			"- 已部署：`" + deployed + "`（尚未部署的 #245 随下一次部署）\n"
	}
	tests := map[string]struct {
		documents map[string]string
		want      []string
	}{
		"chain": {documents: map[string]string{
			"docs/status/2026-11-04.md":   snapshot("70853075ca40", "61744597"),
			"docs/status/2026-11-10.md":   snapshot("61744597719c", "0f04f74e"),
			"docs/status/2026-11-10-2.md": snapshot("0f04f74e", "c738affa140b"),
		}},
		"deploy without a snapshot": {
			documents: map[string]string{"docs/status/2026-11-04.md": snapshot("70853075ca40", "61744597719c")},
			want:      []string{currentDocument + " names c738affa140b as deployed, but the newest snapshot docs/status/2026-11-04.md says the next deploy was 61744597719c"},
		},
		"gap": {
			documents: map[string]string{
				"docs/status/2026-11-04.md": snapshot("70853075ca40", "61744597719c"),
				"docs/status/2026-11-16.md": snapshot("bfb8f04b", "c738affa140b"),
			},
			want: []string{"docs/status/2026-11-04.md says the next deploy was 61744597719c, but docs/status/2026-11-16.md records bfb8f04b as deployed"},
		},
		"unmarked": {
			documents: map[string]string{
				"docs/status/2026-11-04.md": "# 当前状态\n\n- 已部署：`70853075ca40`\n",
				"docs/status/2026-11-10.md": "# 状态快照\n\n下一次部署：`c738affa140b`\n\n- 已部署：`61744597719c`\n",
				"docs/status/notes.md":      "# 说明\n",
			},
			want: []string{
				"docs/status/2026-11-04.md needs exactly one line starting with 下一次部署：`<commit>`",
				"docs/status/2026-11-10.md: say that it is a snapshot and link " + currentDocument,
			},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, map[string]string{currentDocument: current})
			writeDocuments(t, root, test.documents)
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

func TestValidateDocumentationMatchesADRStatusWithIndex(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/adr/0001-accepted.md":          "# 0001\n\n状态：accepted（2026-10-10）\n",
		"docs/adr/0002-proposed.md":          "# 0002\n\n状态：proposed（2026-10-12，随 PR 提交评审）\n",
		"docs/adr/0003-unmarked.md":          "# 0003\n\n状态：proposed\n",
		"docs/adr/0004-overmarked.md":        "# 0004\n\n状态：accepted\n",
		"docs/adr/0005-superseded.md":        "# 0005\n\n状态：superseded by [0006](0006-no-status.md)\n",
		"docs/adr/0006-no-status.md":         "# 0006\n\nThe decision.\n",
		"docs/adr/0007-amended.md":           "# 0007\n\nStatus: amended by [0001](0001-accepted.md).\n",
		"docs/adr/0008-unlisted.md":          "# 0008\n\n状态：accepted\n",
		"docs/adr/0009-english-status.md":    "# 0009\n\nStatus: Proposed\n",
		"docs/adr/0010-dot.md":               "# 0010\n\n状态：proposed\n",
		"docs/adr/0011-fragment.md":          "# 0011\n\n状态：accepted\n",
		"docs/adr/0012-angle.md":             "# 0012\n\n状态：proposed\n",
		"docs/adr/0013-prose-marker.md":      "# 0013\n\n状态：proposed\n",
		"docs/adr/0014-mentions-proposed.md": "# 0014\n\n状态：accepted\n",
		"docs/adr/0015-chinese-status.md":    "# 0015\n\n状态：提议中\n",
		"docs/adr/0016-bold-status.md":       "# 0016\n\n**状态**：proposed\n",
		"docs/adr/0017-body-status.md":       "# 0017\n\n背景与决定。\n\n## 后果\n\n状态：accepted 的 ADR 不再改写。\n",
		"docs/adr/0018-late-status.md":       "# 0018\n\n背景与决定。\n\n状态：accepted\n\n## 后果\n",
		"docs/adr/README.md": "# ADR\n\n" +
			"- [0001：已接受](0001-accepted.md)（修订 0007）\n" +
			"- [0002：提议](0002-proposed.md)（proposed）\n" +
			"- [0003：漏标](0003-unmarked.md)\n" +
			"- [0004：多标](0004-overmarked.md)（proposed）\n" +
			"- [0005：已替代](0005-superseded.md)（superseded，见 0006）\n" +
			"- [0006：无状态](0006-no-status.md)\n" +
			"- [0007：已修订](0007-amended.md)（已被 0001 修订）\n" +
			"- [0009：英文状态](0009-english-status.md)（proposed）\n" +
			"- [0010：相对路径](./0010-dot.md)（proposed）\n" +
			"- [0011：锚点](0011-fragment.md#决定)\n" +
			"- [0012：尖括号](<0012-angle.md>)（proposed）\n" +
			"- [0013：标记带说明](0013-prose-marker.md)（proposed；取代 0005 中已 superseded 的段落）\n" +
			"- [0014：提到别的状态](0014-mentions-proposed.md)（取代 0002 的 proposed 方案）\n" +
			"- [0015：中文状态](0015-chinese-status.md)\n" +
			"- [0016：加粗状态](0016-bold-status.md)（proposed）\n" +
			"- [0017：正文提到状态](0017-body-status.md)（proposed）\n" +
			"- [0018：状态行不在标题下](0018-late-status.md)（proposed）\n" +
			"- [0001：重复](0001-accepted.md)（proposed）\n" +
			"\n0002 的背景见 [0002](0002-proposed.md)。\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/adr/0003-unmarked.md says proposed but docs/adr/README.md marks it accepted",
		"docs/adr/0004-overmarked.md says accepted but docs/adr/README.md marks it proposed",
		"docs/adr/0008-unlisted.md is not listed in docs/adr/README.md",
		"docs/adr/0015-chinese-status.md: start the 状态 line with proposed, accepted or superseded",
		"docs/adr/0018-late-status.md: move the 状态 line directly under the title",
		"docs/adr/README.md lists 0001-accepted.md more than once",
	})
}

func TestValidateDocumentationKeepsADRNumbersApart(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/adr/0001-first.md":   "# 0001\n\n状态：accepted\n",
		"docs/adr/0002-second.md":  "# 0002\n\n状态：accepted\n",
		"docs/adr/0002-clash.md":   "# 0002\n\n状态：accepted\n",
		"docs/adr/0003-arrived.md": "# 0003\n\n状态：proposed\n",
		"docs/adr/README.md": "# ADR\n\n" +
			"- [0001：第一](0001-first.md)\n" +
			"- [0002：第二](0002-second.md)\n" +
			"- [0002：撞号](0002-clash.md)\n" +
			"- [0003：已合并](0003-arrived.md)（proposed）\n" +
			"- 0003：已合并（draft，PR #3）\n" +
			"- 0004：分支上（draft，PR #4）\n" +
			"- 0005：另一个分支（draft，PR #5）\n" +
			"- 0005：同号的分支（draft，PR #6）\n" +
			"\n2026 年 0006 号之后再议。\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/adr/0002-clash.md and docs/adr/0002-second.md share the number 0002",
		"docs/adr/README.md still holds 0003 for a branch, but docs/adr/0003-arrived.md has it",
		"docs/adr/README.md holds 0005 more than once",
	})
}

func TestValidateDocumentationKeepsInvestigationStatusInOnePlace(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/investigations/2026-10-01-open.md":         "# 调查\n\n状态：open\n更新时间：2026-10-01\n",
		"docs/investigations/2026-10-02-checked.md":      "# 调查\n\n状态：fixed（PR #2），待实机验收\n",
		"docs/investigations/2026-10-03-unchecked.md":    "# 调查\n\n状态：fixed，待实机验收\n",
		"docs/investigations/2026-10-04-resolved.md":     "# 调查\n\n状态：resolved；回归测试即证据，实机无可补充\n",
		"docs/investigations/2026-10-05-superseded.md":   "# 调查\n\n状态：superseded by ADR 0008\n",
		"docs/investigations/2026-10-06-pending.md":      "# 调查\n\n状态：fixed locally；Experimental NAS verification pending\n",
		"docs/investigations/2026-10-07-fix-in-pr.md":    "# 调查\n\n状态：fix in PR #39\n",
		"docs/investigations/2026-10-08-no-status.md":    "# 调查\n\n症状。\n",
		"docs/investigations/2026-10-09-unlisted.md":     "# 调查\n\n状态：resolved\n",
		"docs/investigations/2026-10-10-index-status.md": "# 调查\n\n状态：resolved\n",
		"docs/investigations/_TEMPLATE.md":               "# <问题标题>\n\n状态：open\n",
		"docs/investigations/README.md": "# 调查记录\n\n" +
			"- [2026-10-01：开放](2026-10-01-open.md)\n" +
			"- [2026-10-02：已核对](2026-10-02-checked.md)\n" +
			"- [2026-10-03：未核对](2026-10-03-unchecked.md)\n" +
			"- [2026-10-04：已解决](2026-10-04-resolved.md)\n" +
			"- [2026-10-05：已替代](2026-10-05-superseded.md)\n" +
			"- [2026-10-06：待验收](2026-10-06-pending.md)\n" +
			"- [2026-10-07：旧写法](2026-10-07-fix-in-pr.md)\n" +
			"- [2026-10-08：无状态](2026-10-08-no-status.md)\n" +
			"- [2026-10-10：索引带状态](2026-10-10-index-status.md)（resolved）\n" +
			"\n从 [`_TEMPLATE.md`](_TEMPLATE.md) 创建。\n",
		acceptanceRunbook: "# 验收\n\n状态：draft\n\n- 核对（[调查](../investigations/2026-10-02-checked.md)）。\n" +
			"- 核对（[调查](../investigations/2026-10-06-pending.md#后续工作)）。\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/investigations/2026-10-03-unchecked.md is fixed, but " + acceptanceRunbook + " has no check that links it",
		"docs/investigations/2026-10-07-fix-in-pr.md: start the 状态 line under the title with open, fixed, resolved or superseded",
		"docs/investigations/2026-10-08-no-status.md: start the 状态 line",
		"docs/investigations/2026-10-09-unlisted.md is not listed in " + investigationIndex,
		investigationIndex + " gives 2026-10-10-index-status.md a status",
	})
}

func TestValidateDocumentationMatchesSpecAndRunbookStatusWithIndex(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/specs/music.md":     "# 音乐\n\n状态：implemented\n",
		"docs/specs/disks.md":     "# 硬盘\n\n状态：partial（M1 implemented；M2 draft）\n",
		"docs/specs/scoring.md":   "# 打分\n\n状态：implemented（2026-11-13 起装在实验 NAS 上）\n",
		"docs/specs/photos.md":    "# 相册\n\n状态：M1 implemented；M2 draft\n",
		"docs/specs/unlisted.md":  "# 漏列\n\n状态：draft\n",
		"docs/specs/_TEMPLATE.md": "# <功能名称>\n\n状态：draft\n",
		specIndex: "# 功能规格\n\n- [音乐](music.md)（implemented；在 `main` 上）\n- [硬盘](disks.md)（M1 implemented）\n" +
			"- [打分](scoring.md)（draft；实验 NAS 待安装）\n- [相册](photos.md)（partial）\n\n从 [`_TEMPLATE.md`](_TEMPLATE.md) 创建。\n",
		"docs/runbooks/install.md": "# 安装\n\n公开记录已遮去实例标识。\n\n状态：verified（2026-10-08）\n",
		"docs/runbooks/family.md":  "# 恢复\n\n状态：verified（2026-10-09 在实验 NAS 上执行）\n",
		runbookIndex:               "# 运行手册\n\n- [安装](install.md)（verified）\n- [恢复](family.md)（verified；2026-10-09 执行）\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/specs/disks.md is partial, but " + specIndex + " does not mark it （partial）",
		"docs/specs/scoring.md is implemented, but " + specIndex,
		specIndex + " says 待安装 of docs/specs/scoring.md",
		"docs/specs/photos.md: start the 状态 line under the title with draft, partial, implemented, superseded",
		"docs/specs/unlisted.md is not listed in " + specIndex,
		"docs/runbooks/install.md: start the 状态 line under the title with draft, partial, verified",
		runbookIndex + " says 2026-10-09 of docs/runbooks/family.md",
	})
}

func TestValidateDocumentationKeepsDecisionsInOnePlace(t *testing.T) {
	root := t.TempDir()
	writeRequiredDocuments(t, root)
	writeDocuments(t, root, map[string]string{
		"docs/decisions/2026-10-01-waiting.md":      "# 待定\n\n状态：pending\n更新时间：2026-10-01\n",
		"docs/decisions/2026-10-02-unmarked.md":     "# 没标记的待定\n\n状态：pending\n",
		"docs/decisions/2026-10-03-decided.md":      "# 已定\n\n状态：decided（2026-10-05，用户）\n",
		"docs/decisions/2026-10-04-undated.md":      "# 没有日期\n\n状态：decided（用户）\n",
		"docs/decisions/2026-10-05-still-marked.md": "# 定了仍标着\n\n状态：decided（2026-10-06，用户）\n",
		"docs/decisions/2026-10-06-superseded.md":   "# 被取代\n\n状态：superseded by [新的](2026-10-03-decided.md)\n",
		"docs/decisions/2026-10-07-chinese.md":      "# 中文状态\n\n状态：已定\n",
		"docs/decisions/2026-10-08-unlisted.md":     "# 漏列\n\n状态：decided（2026-10-08，用户）\n",
		"docs/decisions/2026-10-09-index-status.md": "# 索引带状态\n\n状态：decided（2026-10-09，用户）\n",
		"docs/decisions/_TEMPLATE.md":               "# <要定的事>\n\n状态：pending\n",
		"docs/adr/0001-proposed.md":                 "# 0001\n\n状态：proposed\n",
		"docs/adr/0003-accepted.md":                 "# 0003\n\n状态：accepted\n",
		"docs/adr/README.md":                        "- [0001：提议](0001-proposed.md)（proposed）\n- [0003：已接受](0003-accepted.md)\n",
		decisionIndex: "# 决定记录\n\n## 索引\n\n### 相册\n\n" +
			"- [待定](2026-10-01-waiting.md)（pending）\n" +
			"- [没标记的待定](2026-10-02-unmarked.md)\n" +
			"- [已定](2026-10-03-decided.md#决定)\n" +
			"- [没有日期](2026-10-04-undated.md)\n" +
			"- [定了仍标着](2026-10-05-still-marked.md)(Pending)\n" +
			"- [被取代](2026-10-06-superseded.md)（见已定的那篇，当时 pending 了两周）\n" +
			"- [中文状态](2026-10-07-chinese.md)\n" +
			"- [索引带状态](2026-10-09-index-status.md)（decided）\n" +
			"\n从 [`_TEMPLATE.md`](_TEMPLATE.md) 创建。\n",
		currentDocument: "# 当前状态\n\n更新时间：2026-10-10\n\n- 已部署：`80b602275b86`\n\n## 待用户决定\n\n" +
			"- [决定索引](../decisions/README.md#索引)中标 `（pending）` 的，[ADR 索引](../adr/README.md)中标 `（proposed）` 的。\n" +
			"- [待定](../decisions/2026-10-01-waiting.md#选项)\n" +
			"- [ADR 0001](../adr/0001-proposed.md)，背景见[上游](https://example.com/docs/adr/0003-accepted.md)\n" +
			"\n## 下一步\n\n" +
			"- 落实[已定的决定](../decisions/2026-10-03-decided.md)，另见[待定](../decisions/2026-10-02-unmarked.md)与 [ADR 0003](../adr/0003-accepted.md)。\n",
	})

	assertProblems(t, validateDocumentationProblems(root), []string{
		"docs/decisions/2026-10-02-unmarked.md is pending, but " + decisionIndex + " does not mark it",
		"docs/decisions/2026-10-04-undated.md: give the day it was decided",
		"docs/decisions/2026-10-05-still-marked.md is decided, but " + decisionIndex + " still marks it",
		"docs/decisions/2026-10-07-chinese.md: start the 状态 line under the title with pending, decided or superseded",
		"docs/decisions/2026-10-08-unlisted.md is not listed in " + decisionIndex,
		decisionIndex + " marks 2026-10-09-index-status.md decided",
		currentDocument + " links docs/decisions/2026-10-01-waiting.md under " + waitingHeading,
		currentDocument + " links docs/adr/0001-proposed.md under " + waitingHeading,
	})
}

func TestValidateDocumentationKeepsTheSkillsCopyIdentical(t *testing.T) {
	skill := "---\nname: probe\ndescription: A probe.\n---\n\n# Probe\n"
	tests := map[string]struct {
		copied map[string]string
		want   []string
	}{
		"identical": {copied: map[string]string{".claude/skills/probe/SKILL.md": skill}},
		"edited copy": {
			copied: map[string]string{".claude/skills/probe/SKILL.md": skill + "more\n"},
			want:   []string{".claude/skills/probe/SKILL.md differs from .agents/skills/probe/SKILL.md"},
		},
		"missing copy": {
			copied: map[string]string{},
			want:   []string{".claude/skills/probe/SKILL.md differs"},
		},
		"copy without source": {
			copied: map[string]string{".claude/skills/probe/SKILL.md": skill, ".claude/skills/old/SKILL.md": skill},
			want:   []string{".claude/skills/old/SKILL.md has no source in .agents/skills"},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, map[string]string{".agents/skills/probe/SKILL.md": skill})
			writeDocuments(t, root, test.copied)
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

func TestValidateDocumentationCapsContributing(t *testing.T) {
	tests := map[string]struct {
		documents map[string]string
		want      []string
	}{
		"within the cap": {documents: map[string]string{
			contributingFile:           strings.Repeat("x", contributingMaxBytes),
			"docs/" + contributingFile: strings.Repeat("x", contributingMaxBytes+1),
		}},
		"over": {
			documents: map[string]string{contributingFile: strings.Repeat("x", contributingMaxBytes+1)},
			want:      []string{fmt.Sprintf("CONTRIBUTING.md is %d bytes, over the %d-byte cap", contributingMaxBytes+1, contributingMaxBytes)},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, test.documents)
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

func TestValidateDocumentationCapsAgentsFiles(t *testing.T) {
	tests := map[string]struct {
		documents map[string]string
		want      []string
	}{
		"within the caps": {documents: map[string]string{
			agentsFile:       strings.Repeat("x", rootAgentsMaxBytes),
			"web/AGENTS.md":  strings.Repeat("x", localAgentsMaxBytes),
			"web/NOTES.md":   strings.Repeat("x", rootAgentsMaxBytes+1),
			"docs/AGENTS.md": "# Docs\n",
		}},
		"root over": {
			documents: map[string]string{agentsFile: strings.Repeat("x", rootAgentsMaxBytes+1)},
			want:      []string{fmt.Sprintf("AGENTS.md is %d bytes, over the %d-byte cap", rootAgentsMaxBytes+1, rootAgentsMaxBytes)},
		},
		"local over": {
			documents: map[string]string{"internal/x/AGENTS.md": strings.Repeat("x", localAgentsMaxBytes+1)},
			want:      []string{fmt.Sprintf("internal/x/AGENTS.md is %d bytes, over the %d-byte cap", localAgentsMaxBytes+1, localAgentsMaxBytes)},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, test.documents)
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

func TestValidateDocumentationKeepsTheQueuesLinked(t *testing.T) {
	header := "# 当前状态\n\n更新时间：2026-11-23\n\n- 已部署：`a40311de890b`\n"
	missing := func(index string) string {
		return currentDocument + " does not link " + index + " under " + waitingHeading
	}
	tests := map[string]struct {
		current string
		want    []string
	}{
		"both indexes":  {current: header + waitingSection},
		"no section":    {current: header, want: []string{missing(decisionIndex), missing(adrIndex)}},
		"empty section": {current: header + "\n" + waitingHeading + "\n\n没有待定的事。\n", want: []string{missing(decisionIndex), missing(adrIndex)}},
		"one mistyped": {
			current: header + "\n" + waitingHeading + "\n\n- [决定索引](../decisions/README.md#索引)、[ADR 索引](../adr/READ.md)\n",
			want:    []string{missing(adrIndex)},
		},
		"under another heading": {
			current: header + "\n## 下一步\n\n- 见[决定索引](../decisions/README.md)与 [ADR 索引](../adr/README.md)。\n",
			want:    []string{missing(decisionIndex), missing(adrIndex)},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeRequiredDocuments(t, root)
			writeDocuments(t, root, map[string]string{currentDocument: test.current})
			assertProblems(t, validateDocumentationProblems(root), test.want)
		})
	}
}

// waitingSection is the section every current-state page needs: links to the
// two indexes that mark what waits for the user.
const waitingSection = "\n## 待用户决定\n\n- [决定索引](../decisions/README.md#索引)、[ADR 索引](../adr/README.md#索引)\n"

func validateDocumentationProblems(root string) []string {
	problems, _ := validateDocumentation(root)
	return problems
}

func assertProblems(t *testing.T, problems, want []string) {
	t.Helper()
	if len(problems) != len(want) {
		t.Fatalf("validateDocumentation() problems = %v, want %v", problems, want)
	}
	for _, fragment := range want {
		if !slices.ContainsFunc(problems, func(problem string) bool { return strings.Contains(problem, fragment) }) {
			t.Errorf("validateDocumentation() problems = %v, want one containing %q", problems, fragment)
		}
	}
}

func writeRequiredDocuments(t *testing.T, root string) {
	t.Helper()
	documents := map[string]string{}
	for _, name := range requiredDocuments {
		documents[name] = "# Test\n"
	}
	// The specs and the runbook that these tests write are listed.
	documents[specIndex] = "# Test\n\n- [音乐](music.md)（implemented）\n- [人物](photo-people.md)（draft）\n"
	documents[runbookIndex] = "# Test\n\n- [验收](accept-features-on-experimental-nas.md)（draft）\n"
	documents[currentDocument] = "# Test\n\n更新时间：2026-10-06\n\n- 已部署：`80b602275b86`\n" + waitingSection
	writeDocuments(t, root, documents)
}

func writeDocuments(t *testing.T, root string, documents map[string]string) {
	t.Helper()
	for name, content := range documents {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
