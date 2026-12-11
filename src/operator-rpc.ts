import { Rpc } from "@opencode/plugin/rpc";

export interface SidebarStatus {
  profile: string | null;
  identity: "unbound" | "ready" | "unavailable";
  groups: { name: string | null; active: boolean }[];
  groupsKnown: boolean;
}

const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] } as const;

export const MarmotOperator = Rpc.define({
  id: "marmot.operator",
  methods: {
    acceptAndAttach: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          inviteId: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
          expectedProfile: { type: "string", minLength: 1 },
          expectedPubkey: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
        required: ["sessionID", "inviteId", "expectedProfile", "expectedPubkey"],
        additionalProperties: false,
      },
      output: {
        type: "object", properties: { groupId: { type: "string" } },
        required: ["groupId"], additionalProperties: false,
      },
      errors: { operator_error: { type: "object", additionalProperties: false } },
    },
    sidebar: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          profile: nullableString,
          identity: { type: "string", enum: ["unbound", "ready", "unavailable"] },
          groupsKnown: { type: "boolean" },
          groups: {
            type: "array",
            items: {
              type: "object",
              properties: { name: nullableString, active: { type: "boolean" } },
              required: ["name", "active"],
              additionalProperties: false,
            },
          },
        },
        required: ["profile", "identity", "groups", "groupsKnown"],
        additionalProperties: false,
      },
    },
    execute: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          text: { type: "string" },
          expectedProfile: { anyOf: [{ type: "string" }, { type: "null" }] },
          expectedPubkey: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["sessionID", "text"],
        additionalProperties: false,
      },
      output: { type: "string" },
      errors: { operator_error: { type: "object", additionalProperties: false } },
    },
  },
  events: {},
});
