import { expect, it } from "vitest";

import { sendText } from "./messageText.ts";

type Sent = Parameters<typeof sendText>[0];

const sent = (reason: string | null, status = "refused") =>
  sendText(
    {
      duplicate: false,
      message: { id: "m-1", item: null, session: null, sender: null, to: "ada" },
      wake: { evidence: { outcome: "refused", reason, wake: null }, status },
    } as unknown as Sent,
    () => undefined,
  );

it("a send says that the wake service woke nobody, and the next step", () => {
  expect(sent("wake-service-unreachable")).toContain(
    "\nNo wake service answers, so nobody was woken. Next: service show, which says what to do\n",
  );
  // The refusal stays recorded after the service announced the message.
  expect(sent("wake-service-unreachable")).toContain("ada is woken once the service runs\n");
  expect(sent("wake-service-incompatible")).toContain("does not fit this version of the kit");
  expect(sent("manual-list-required")).not.toContain("service");
  expect(sent(null)).not.toContain("service");
  // A Pi Roam session that started without a wake service has never connected, and runs.
  expect(sent("session-not-running")).toContain(
    "runs or has connected yet; the next one that does",
  );
});

it("a send whose own wake was refused does not report the wake of another message", () => {
  const seenLater = "Delivery: ada sees it when it next reads its messages";
  expect(sent("manual-list-required", "coalesced")).toContain(seenLater);
  expect(sent("manual-list-required", "accepted")).toContain(seenLater);
});
