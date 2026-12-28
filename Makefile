.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149

export NODE_IMAGE

# Both images receive a Git-selected snapshot as their only source mount.
USER_ID := $(shell id -u)
GROUP_ID := $(shell id -g)
DOCKER_RUN := docker run --rm --cpus 4 --memory 4g --pids-limit 512 \
	--user $(USER_ID):$(GROUP_ID) --read-only --cap-drop ALL --security-opt no-new-privileges \
	--mount type=bind,src="$$snapshot",dst=/source,readonly \
	--tmpfs /work:exec,size=3g,uid=$(USER_ID),gid=$(GROUP_ID) \
	--tmpfs /tmp:exec,size=1g,mode=1777 --env HOME=/tmp
NODE_RUN = $(DOCKER_RUN) --env NODE_OPTIONS=--no-experimental-sqlite --workdir /work $(NODE_IMAGE) sh -ec '\
	cp -a /source/. .; \
	sh tests/container/check $(1)'
SHELLCHECK_RUN := $(DOCKER_RUN) --network none --workdir /source --entrypoint /bin/shellcheck \
	$(SHELLCHECK_IMAGE) -x -P SCRIPTDIR tests/container/admit tests/container/check tests/container/pack \
	tests/macos/check tests/macos/service

# The package scripts name each step; tests/container/check invokes them for the Make targets,
# locally and in CI.

# tests/container/admit refuses with exit 75 while the one-minute load is at or above twice the
# CPU count.
define VERIFY
	@set -eu; tests/container/admit; \
	snapshot=$$(mktemp -d); trap 'rm -rf -- "$$snapshot"' EXIT; \
	node scripts/check-source.ts "$$snapshot"; \
	$(1)
endef

# check runs lint, test and build. lint also runs shellcheck on the container scripts, which
# shellcheck runs alone.
.PHONY: check lint shellcheck test build macos pack
check:
	$(call VERIFY,$(SHELLCHECK_RUN) && $(call NODE_RUN,check))
lint:
	$(call VERIFY,$(SHELLCHECK_RUN) && $(call NODE_RUN,lint))
shellcheck:
	$(call VERIFY,$(SHELLCHECK_RUN))
test:
	$(call VERIFY,$(call NODE_RUN,test))
build:
	$(call VERIFY,$(call NODE_RUN,build))

# For the macOS job of CI, which has no containers.
macos:
	@sh tests/macos/check

# The release archive of the exact commit COMMIT, in the new absolute directory OUT.
pack:
	@./tests/container/pack "$(COMMIT)" "$(OUT)"
