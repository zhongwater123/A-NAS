package httpapi_test

import (
	"flag"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/openapitest"
)

// uncheckedList names the operations of the contract that nothing in this
// package answers with a 2xx status checked against the contract: no test,
// and not the tool that asks every operation (automatic_test.go).
const uncheckedList = "testdata/unchecked-operations.txt"

// TestMain compares, after a run of every test, the operations of the
// contract that no checked exchange answered with a 2xx status with
// uncheckedList, and fails the run when they differ (#273, #307):
//
//   - an operation missing from the list is new, or lost its check: when the
//     tool does not get a successful answer of it by itself, give it a test
//     whose successful answer goes through openapitest.Check;
//   - an operation on the list that is checked now comes off the list, so that
//     it cannot lose the check again unseen.
//
// A run of some of the tests (-run, -skip, -list) checks less and compares
// nothing. A run without the tool (go test without ANAS_CONTRACT_TOOL, the
// race detector's run) knows of the tests' successes alone: it can tell that
// an operation comes off the list, and not that one is missing from it, which
// it says. `make test` runs the tool.
func TestMain(m *testing.M) {
	code := m.Run()
	if code == 0 && wholeRun() {
		missing, err := openapitest.WithoutSuccess()
		if err != nil {
			fmt.Println("contract:", err)
			os.Exit(1)
		}
		listed, err := readList(uncheckedList)
		if err != nil {
			fmt.Println("contract:", err)
			os.Exit(1)
		}
		unlisted, checked := difference(missing, listed), difference(listed, missing)
		switch {
		case len(unlisted) > 0 && !automaticRan.Load():
			fmt.Printf("contract: %d operations are not in %s and have no test with a checked 2xx; "+
				"whether the tool checks them only `make test` tells (%s).\n", len(unlisted), uncheckedList, contractTool)
		case len(unlisted) > 0:
			fmt.Printf("contract: answered no checked 2xx and not in %s (%d).\n"+
				"Check a successful answer of each against the contract (openapitest.Check):\n  %s\n",
				uncheckedList, len(unlisted), strings.Join(unlisted, "\n  "))
			code = 1
		}
		if len(checked) > 0 {
			fmt.Printf("contract: in %s, but answers a checked 2xx now or left the contract (%d).\n"+
				"Take off the list:\n  %s\n", uncheckedList, len(checked), strings.Join(checked, "\n  "))
			code = 1
		}
	}
	os.Exit(code)
}

// wholeRun tells whether every test of the package ran.
func wholeRun() bool {
	for _, name := range []string{"test.run", "test.skip", "test.list"} {
		if selected := flag.Lookup(name); selected != nil && selected.Value.String() != "" {
			return false
		}
	}
	return true
}

// readList returns the operations a list names, one "METHOD /path" a line;
// lines that start with # are comments.
func readList(name string) ([]string, error) {
	content, err := os.ReadFile(name)
	if err != nil {
		return nil, err
	}
	var operations []string
	for line := range strings.Lines(string(content)) {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if slices.Contains(operations, line) {
			return nil, fmt.Errorf("%s names %s twice", name, line)
		}
		operations = append(operations, line)
	}
	return operations, nil
}

// difference returns the members of a that b lacks, in a's order.
func difference(a, b []string) []string {
	var only []string
	for _, item := range a {
		if !slices.Contains(b, item) {
			only = append(only, item)
		}
	}
	return only
}
