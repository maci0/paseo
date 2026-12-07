import type { validateWSOutboundMessage as ValidateOutbound } from "@getpaseo/protocol/validation/ws-outbound";

let validate: typeof ValidateOutbound | undefined;
let loading: Promise<void> | undefined;

export function prepareOutboundValidator(): Promise<void> | undefined {
  if (validate) return;
  loading ??= import("@getpaseo/protocol/validation/ws-outbound")
    .then((module) => {
      validate = module.validateWSOutboundMessage;
      return undefined;
    })
    .finally(() => {
      loading = undefined;
    });
  return loading;
}

export function validateWSOutboundMessage(input: unknown): ReturnType<typeof ValidateOutbound> {
  if (!validate) throw new Error("Outbound validator must load before connecting");
  return validate(input);
}
