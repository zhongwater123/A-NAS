package httpapi_test

import "github.com/zhongwater123/A-NAS/internal/accounts"

// Use this for disposable accounts when password handling is not under test.
// Keep sessions and authorization real; product and password-reset tests
// continue to exercise the production defaults.
var fixturePasswordCost = accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1}
