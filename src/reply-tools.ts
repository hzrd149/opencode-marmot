import type { Plugin } from "@opencode/plugin";
import type { Marmots } from "./marmots.ts";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
type SessionID = Parameters<Tool["execute"]>[1]["sessionID"];

export function addReplyTools(editor: Editor, access: {
  run<T>(id: SessionID, work: () => Promise<T>): Promise<T>;
  attachedClient(id: SessionID, groupId: string, signal: AbortSignal): Promise<Marmots>;
  shutdown: AbortSignal;
}) {
  const descriptions = {
    reply: "Reply to a specific chat in this attached Marmot group.",
    react: "React to a specific chat with an emoji or + in this attached Marmot group.",
    reactions: "Read retained reactions and their authors for a specific chat in this attached Marmot group.",
  };
  for (const action of ["reply", "react", "reactions"] as const) {
    const field = action === "reply" ? "text" : "reaction";
    const writes = action !== "reactions";
    editor.add({
      name: `marmot_${action}`,
      description: descriptions[action],
      input: { type: "object", properties: {
        groupId: { type: "string", description: "Attached MLS group ID." },
        messageId: { type: "string", description: "Full chat message ID from marmot_read or a wake-up." },
        ...(writes ? { [field]: { type: "string", minLength: 1 } } : {}),
      }, required: ["groupId", "messageId", ...(writes ? [field] : [])], additionalProperties: false },
      execute: async (input, context) => access.run(context.sessionID, async () => {
        const args = input as Record<string, string>;
        const signal = AbortSignal.any([context.signal, access.shutdown]);
        const client = await access.attachedClient(context.sessionID, args.groupId, signal);
        return { content: JSON.stringify(await client.targeted(action, args.groupId, args.messageId, args[field]), null, 2) };
      }),
    });
  }
}
