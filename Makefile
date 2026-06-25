# Top-level developer entry points. The Pebble SDK build itself is `pebble
# build` (see README); this Makefile wraps formatting and the test suites.

FORMAT_SRCS = $(wildcard src/c/*.c src/c/*.h) \
              src/pkjs/index.js \
              test/test_watchface.c test/pebble_mock.c test/pebble.h

JS_TESTS = test-js/weather-mode.test.js test-js/weather-fetch.test.js

.PHONY: format format-check test test-c test-js build

format:
	clang-format -i $(FORMAT_SRCS)

format-check:
	clang-format --dry-run -Werror $(FORMAT_SRCS)

# C-only test suite — runs without a JS interpreter.
test-c: format-check
	$(MAKE) -C test test

# JS test suite — runs in Node's built-in test runner, no extra deps.
test-js:
	node --test $(JS_TESTS)

# Aggregate target used by CI and the post-commit hook. CI currently
# only runs test-c; run test-js locally before pushing changes that
# touch src/pkjs/.
test: format-check test-c test-js

# Requires the pebble-env virtualenv to be active.
build: format-check
	pebble build
