.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149

export NODE_IMAGE SHELLCHECK_IMAGE
export CHECK_TIMEOUT_SECONDS CHECK_MEMORY CHECK_SCRATCH_SIZE CHECK_WORK_SIZE CHECK_TMP_SIZE

# check runs lint, test and build. lint also runs shellcheck on the container scripts, which
# shellcheck runs alone.
.PHONY: check lint shellcheck test build pack

check lint shellcheck test build:
	@./tests/container/check-stock $@

# The release archive of the exact commit COMMIT, in the new absolute directory OUT.
pack:
	@./tests/container/pack "$(COMMIT)" "$(OUT)"
