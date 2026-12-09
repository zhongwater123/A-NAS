package files_test

import "github.com/zhongwater123/A-NAS/internal/accounts"

// File tests create disposable accounts for ownership and space membership.
// Keep account creation real without paying the production hashing cost.
var fixturePasswordCost = accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1}
