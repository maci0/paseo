import { z } from "zod";

// Use only for immutable objects projected from live state.
export function cacheWriteValidation<T>(schema: z.ZodType<T>) {
  const validated = new WeakMap<object, T>();
  return z.unknown().transform((value, context) => {
    if (typeof value === "object" && value !== null) {
      const existing = validated.get(value);
      if (existing) return existing;
    }
    const result = schema.safeParse(value);
    if (!result.success) {
      for (const issue of result.error.issues) {
        context.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
      return z.NEVER;
    }
    if (typeof value === "object" && value !== null) validated.set(value, result.data);
    return result.data;
  });
}
