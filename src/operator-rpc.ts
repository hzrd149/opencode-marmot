import { Rpc } from "@opencode/plugin/rpc";

export const MarmotOperator = Rpc.define({
  id: "marmot.operator",
  methods: {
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
