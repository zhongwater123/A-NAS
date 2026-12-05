package domain

import "errors"

// A video's preview proxy (getVideoCutProxy; docs/architecture/venus-cut.md,
// decision 1): every video a project is given is made into one in advance.
var (
	// ErrProxyNotReady: the proxy is not made yet (409 proxy_not_ready).
	// Until step 10a makes proxies, every proxy is.
	ErrProxyNotReady = errors.New("the video's proxy is not made yet")
	// ErrProxyFailed: the proxy could not be made (409 proxy_failed).
	ErrProxyFailed = errors.New("the video's proxy could not be made")
)
