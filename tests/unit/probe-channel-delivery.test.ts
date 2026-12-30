import { describe, expect, test } from "bun:test";
import { compare } from "../../scripts/probe-channel-delivery.ts";
import { channelTags, sightings } from "../../utils/channel-sightings.ts";

const tag = (id: string, source = "helyx-channel") =>
  `<channel source="${source}" chat_id="-100" user="op" message_id="${id}" ts="2026-12-29T10:00:00.000Z">\nhello\n</channel>`;

describe("channelTags", () => {
  test("reads the ids off a helyx tag", () => {
    expect(channelTags(tag("42"))).toEqual([{ messageId: "42", chatId: "-100" }]);
  });

  test("reports a tag without message_id instead of skipping it", () => {
    expect(channelTags('<channel source="helyx-channel" chat_id="-100">x</channel>')).toEqual([
      { messageId: null, chatId: "-100" },
    ]);
  });

  test("ignores other channels", () => {
    expect(channelTags(tag("42", "webhook"))).toEqual([]);
  });
});

describe("sightings", () => {
  test("a user entry from the channel was seen", () => {
    const [s] = sightings({ type: "user", isMeta: true, origin: { kind: "channel" }, message: { content: tag("1") } });
    expect(s).toMatchObject({ messageId: "1", stage: "seen", shape: "user origin=channel meta" });
  });

  test("a tag quoted in a user entry, as a compaction summary does, is not a delivery", () => {
    expect(sightings({ type: "user", message: { content: tag("1") } })[0]).toMatchObject({ stage: "other" });
  });

  test("a subagent's transcript entries are ignored", () => {
    expect(sightings({ type: "user", isSidechain: true, origin: { kind: "channel" }, message: { content: tag("1") } })).toEqual([]);
  });

  test("a queue operation only shows the message was waiting", () => {
    const [s] = sightings({ type: "queue-operation", operation: "enqueue", content: tag("2") });
    expect(s).toMatchObject({ stage: "queued", shape: "queue-operation/enqueue" });
  });

  test("a queued command attachment was seen", () => {
    const [s] = sightings({ type: "attachment", attachment: { type: "queued_command", prompt: tag("3") } });
    expect(s).toMatchObject({ stage: "seen", shape: "attachment/queued_command" });
  });

  test("tags quoted by tools or by the assistant are not deliveries", () => {
    expect(sightings({ type: "assistant", message: { content: [{ type: "text", text: tag("4") }] } })).toEqual([]);
    expect(
      sightings({
        type: "user",
        toolUseResult: { stdout: tag("4") },
        message: { content: [{ type: "tool_result", content: tag("4") }] },
      }),
    ).toEqual([]);
  });

  test("the same message twice in one entry counts once", () => {
    expect(sightings({ type: "user", message: { content: tag("5") }, prompt: tag("5") })).toHaveLength(1);
  });
});

test("compare separates seen, only queued and lost rows, per chat", () => {
  const found = [
    ...sightings({ type: "user", origin: { kind: "channel" }, message: { content: tag("1") } }),
    ...sightings({ type: "queue-operation", operation: "enqueue", content: tag("1") }),
    ...sightings({ type: "queue-operation", operation: "enqueue", content: tag("2") }),
  ];
  const row = (chatId: string, messageId: string) => ({ chatId, messageId, hasAttachments: false });
  const outcomes = compare([row("-100", "1"), row("-100", "2"), row("-100", "3"), row("-200", "1")], found);
  expect(outcomes.map((o) => o.outcome)).toEqual(["seen", "queued-only", "no-trace", "no-trace"]);
});
