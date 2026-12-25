import { Ajv } from "ajv";
import { z } from "zod";
import type { SessionMessageInfo } from "@opencode/client";
import { createJsonSchemaCompiler } from "../../../json-schema-validator.js";

export const STRUCTURED_OUTPUT_TOOL = "paseo_structured_output";
const native = process.versions.v8 === "0.0.0";
const schemas = native ? null : new Ajv({ strict: false, allErrors: true });
const nativeSchemas = native ? createJsonSchemaCompiler() : null;

export function structuredOutput(input: unknown) {
  const schema = z.union([z.boolean(), z.record(z.string(), z.json())]).parse(input);
  const compiled = nativeSchemas ? nativeSchemas.compile(schema) : null;
  const validate = schemas ? schemas.compile(schema) : null;
  return {
    schema,
    assert(history: SessionMessageInfo[]) {
      const start = history.findLastIndex((message) => message.type === "user");
      for (const message of history.slice(start + 1)) {
        if (message.type !== "assistant") continue;
        for (const part of message.content) {
          if (
            part.type !== "tool" ||
            part.name !== STRUCTURED_OUTPUT_TOOL ||
            part.state.status !== "completed"
          )
            continue;
          const result = part.state.metadata?.paseoStructuredOutput;
          if (result === undefined) continue;
          if (compiled && nativeSchemas) {
            const errors = compiled.validate(result);
            if (errors.length > 0)
              throw new Error(
                `Invalid OpenCode structured output: ${nativeSchemas.errorsText(errors)}`,
              );
          } else if (validate && schemas && !validate(result)) {
            throw new Error(
              `Invalid OpenCode structured output: ${schemas.errorsText(validate.errors)}`,
            );
          }
          return;
        }
      }
      throw new Error("OpenCode finished without submitting the required structured output");
    },
  };
}
