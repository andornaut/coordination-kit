import { expect, it } from "vitest";

import { sendText } from "./messageText.ts";

type Sent = Parameters<typeof sendText>[0];

const sent = (reason: string | null) =>
  sendText(
    {
      duplicate: false,
      message: { id: "m-1", item: null, session: null, sender: null, to: "ada" },
      wake: { evidence: { outcome: "refused", reason, wake: null }, status: "refused" },
    } as unknown as Sent,
    () => undefined,
  );

it("a send says that the wake service woke nobody, and the next step", () => {
  expect(sent("wake-service-unreachable")).toContain(
    "\nNo wake service answers, so nobody was woken. Next: service show, which says what to do\n",
  );
  expect(sent("wake-service-incompatible")).toContain("does not fit this version of the kit");
  expect(sent("manual-list-required")).not.toContain("service");
  expect(sent(null)).not.toContain("service");
});
