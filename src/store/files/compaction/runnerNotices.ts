import { isRecord } from "../../../core/encoding/pyjson.ts";
import { payloadText } from "../../eventCodec.ts";
import { busEventId, derivedId, INTERMEDIATE_TYPES } from "../../messages/notices.ts";
import { DELIVERY_KIT_ROLE } from "../../sessions/identity.ts";
import type { StoredEvent } from "../../types.ts";

type RunnerNoticeProof = "verified" | "unverified" | undefined;

function runnerWrote({ actor }: StoredEvent): boolean {
  return actor.role === DELIVERY_KIT_ROLE && actor.nativeId === null && actor.worker === undefined;
}

function passingStage({ payload }: StoredEvent): boolean {
  const { kind, status, type } = payload;
  return (
    typeof type === "string" &&
    !INTERMEDIATE_TYPES.has(type) &&
    ((status === "ok" &&
      (kind === "gate" || kind === "push" || kind === "ci" || kind === "deploy")) ||
      (status === "skipped" && (kind === "gate" || kind === "deploy")))
  );
}

function completionSourcesMatch(completion: StoredEvent, sources: readonly StoredEvent[]): boolean {
  if (
    sources.some(
      ({ payload }) =>
        payload.appId !== completion.payload.appId || payload.sha !== completion.payload.sha,
    )
  ) {
    return false;
  }
  if (completion.payload.source === "legacy-line") {
    const first = sources[0]?.payload;
    return (
      sources.length === 1 &&
      first?.kind === "runner" &&
      first.type === "complete" &&
      first.status === "ok"
    );
  }
  return (
    completion.payload.source === "derived" &&
    sources.length === 4 &&
    sources.every(passingStage) &&
    new Set(sources.map(({ payload }) => payload.kind)).size === 4
  );
}

/** Prove structured runner notices using only identities preserved in the journal. */
export function runnerNoticeVerifier(
  events: readonly StoredEvent[],
  registeredGames: ReadonlySet<string>,
): (original: StoredEvent) => RunnerNoticeProof {
  const games = new Set(registeredGames);
  const runnerEvents = new Map<string, StoredEvent>();
  const eventNoticeSources = new Map<string, StoredEvent>();
  const completions = new Map<string, StoredEvent>();
  for (const event of events) {
    if ((event.kind !== "bus.event" && event.kind !== "bus.complete") || !runnerWrote(event)) {
      continue;
    }
    const { payload } = event;
    const game = payloadText(payload, "appId");
    if (game === null) {
      continue;
    }
    games.add(game);
    if (event.kind === "bus.event") {
      const id = payloadText(payload, "id");
      const type = payloadText(payload, "type");
      const key = payloadText(payload, "key");
      if (
        id !== null &&
        type !== null &&
        key !== null &&
        id === busEventId(game, type, key) &&
        event.key === `bus.event:${id}`
      ) {
        runnerEvents.set(id, event);
        eventNoticeSources.set(derivedId("bus-event", id), event);
      }
    } else {
      const sha = payloadText(payload, "sha");
      const id = payloadText(payload, "messageId");
      if (
        sha !== null &&
        id === derivedId("complete", game, sha) &&
        event.key === `bus.complete:${game}:${sha}`
      ) {
        completions.set(id, event);
      }
    }
  }

  return (original) => {
    const { payload } = original;
    if (
      original.kind !== "msg.sent" ||
      !runnerWrote(original) ||
      payload.from !== DELIVERY_KIT_ROLE
    ) {
      return undefined;
    }
    const id = payloadText(payload, "id");
    const links = Array.isArray(payload.links) ? payload.links.filter(isRecord) : [];
    const claims = links.filter(({ kind }) => kind === "event");
    if (id === null || claims.length === 0) {
      return undefined;
    }
    const eventSource = eventNoticeSources.get(id);
    const completion = completions.get(id);
    const commitLinks = links.filter(({ kind }) => kind === "commit");
    const [commit] = commitLinks;
    const sha = commit?.ref;
    const claimsEventNotice =
      eventSource !== undefined ||
      claims.some(({ ref }) => typeof ref === "string" && derivedId("bus-event", ref) === id);
    const claimsCompletion =
      completion !== undefined ||
      (typeof sha === "string" &&
        [...games].some((game) => derivedId("complete", game, sha) === id));
    if (!claimsEventNotice && !claimsCompletion) {
      return undefined;
    }
    if (original.key !== `msg.sent:${id}`) {
      return "unverified";
    }
    const sources: StoredEvent[] = [];
    for (const { ref } of claims) {
      const source = typeof ref === "string" ? runnerEvents.get(ref) : undefined;
      if (source === undefined || source.seq >= original.seq) {
        return "unverified";
      }
      sources.push(source);
    }
    if (claimsEventNotice) {
      const sourceSha = eventSource?.payload.sha;
      const matchingCommit =
        sourceSha === null
          ? commitLinks.length === 0
          : commitLinks.length === 1 && sha === sourceSha;
      return sources.length === 1 && sources[0] === eventSource && matchingCommit
        ? "verified"
        : "unverified";
    }
    return completion !== undefined &&
      completion.seq > original.seq &&
      commitLinks.length === 1 &&
      sha === completion.payload.sha &&
      completionSourcesMatch(completion, sources)
      ? "verified"
      : "unverified";
  };
}
