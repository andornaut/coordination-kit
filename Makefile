.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.12.0

# Both images receive the same Git-selected snapshot as their only source mount.
USER_ID := $(shell id -u)
GROUP_ID := $(shell id -g)
DOCKER_RUN := docker run --rm --cpus 4 --memory 4g --pids-limit 512 \
	--user $(USER_ID):$(GROUP_ID) --read-only --cap-drop ALL --security-opt no-new-privileges \
	--mount type=bind,src="$$snapshot",dst=/source,readonly \
	--tmpfs /work:exec,size=3g,uid=$(USER_ID),gid=$(GROUP_ID) \
	--tmpfs /tmp:exec,size=1g,mode=1777 --env HOME=/tmp
# `check` reads documentation at HEAD, so the copy is committed to a scratch repository.
NODE_RUN = $(DOCKER_RUN) --env NODE_OPTIONS=--no-experimental-sqlite --workdir /work $(NODE_IMAGE) sh -ec '\
	cp -a /source/. .; \
	git init -q -b main; git add -A; \
	git -c user.name=check -c user.email=check@example.invalid commit -q -m snapshot; \
	npm ci --ignore-scripts --no-audit --no-fund; \
	npm --prefix tests/contract ci --ignore-scripts --no-audit --no-fund; \
	$(1)'
SHELLCHECK_RUN := $(DOCKER_RUN) --network none --workdir /source $(SHELLCHECK_IMAGE) \
	-x -P SCRIPTDIR scripts/check.sh scripts/pack.sh tests/contract/run.sh

LINT := npm run check && npm run lint:node && npm run lint:markdown && npm run lint:docs && npm run lint:work
TEST := npm run build && npm test && npm run contract
BUILD := npm run build && npm run package:check

define VERIFY
	@set -eu; snapshot=$$(mktemp -d); trap 'rm -rf -- "$$snapshot"' EXIT; \
	node scripts/check-source.ts "$$snapshot"; \
	$(call NODE_RUN,$(1))$(2)
endef

.PHONY: check lint test build
check:
	$(call VERIFY,$(LINT) && $(TEST) && npm run package:check, && $(SHELLCHECK_RUN))
lint:
	$(call VERIFY,$(LINT), && $(SHELLCHECK_RUN))
test:
	$(call VERIFY,$(TEST))
build:
	$(call VERIFY,$(BUILD))
