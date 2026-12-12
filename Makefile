.DEFAULT_GOAL := check

NODE_IMAGE := node:24.24.0
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.11.0

export NODE_IMAGE SHELLCHECK_IMAGE
export CHECK_TIMEOUT_SECONDS CHECK_MEMORY CHECK_SCRATCH_SIZE CHECK_WORK_SIZE CHECK_TMP_SIZE

.PHONY: check lint

check lint:
	@./tests/container/check-stock
