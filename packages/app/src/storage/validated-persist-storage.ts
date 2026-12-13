import { z } from "zod";
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";

export function createValidatedPersistStorage<State, WriteState = State>(
  backingStorage: StateStorage,
  stateSchema: z.ZodType<State>,
  // Opt in only when callers preserve state references until values change.
  options: {
    skipUnchanged?: boolean;
    writeSchema?: z.ZodType<WriteState>;
    read?: (name: string) => Promise<unknown>;
    write?: (name: string, value: StorageValue<State | WriteState>) => unknown;
    serialize?: (value: StorageValue<State | WriteState>) => string;
  } = {},
): PersistStorage<State | WriteState> {
  const envelopeSchema = z.strictObject({
    state: stateSchema,
    version: z.number().int().nonnegative().optional(),
  });

  const writeEnvelopeSchema = options.writeSchema
    ? envelopeSchema.extend({ state: options.writeSchema })
    : envelopeSchema;

  const accepted = new Map<string, StorageValue<State | WriteState>>();
  const reading = new Set<string>();

  async function read(name: string): Promise<StorageValue<State> | null> {
    let decoded: unknown;
    if (options.read) {
      decoded = await options.read(name);
      if (decoded === null) return null;
    } else {
      const raw = await backingStorage.getItem(name);
      if (raw === null) return null;
      try {
        decoded = JSON.parse(raw);
      } catch {
        await backingStorage.removeItem(name);
        return null;
      }
    }

    const result = envelopeSchema.safeParse(decoded);
    if (!result.success) {
      await backingStorage.removeItem(name);
      return null;
    }
    return result.data;
  }

  return {
    getItem: async (name) => {
      accepted.delete(name);
      reading.add(name);
      try {
        return await read(name);
      } finally {
        reading.delete(name);
      }
    },
    setItem: async (name, value) => {
      // A store that changes before hydration settles writes the defaults it started with.
      // Hydration then merges the stored state in memory without writing it back, so that
      // write would replace the stored state until the next change.
      if (reading.has(name)) return;
      const previous = accepted.get(name);
      if (
        options.skipUnchanged &&
        previous &&
        previous.state === value.state &&
        previous.version === value.version
      )
        return;
      const result = writeEnvelopeSchema.safeParse(value);
      if (!result.success) {
        accepted.delete(name);
        await backingStorage.removeItem(name);
        return;
      }
      if (options.skipUnchanged) accepted.set(name, value);
      try {
        if (options.write) await options.write(name, result.data);
        else await backingStorage.setItem(name, (options.serialize ?? JSON.stringify)(result.data));
      } catch (error) {
        if (accepted.get(name) === value) accepted.delete(name);
        throw error;
      }
    },
    removeItem: (name) => {
      accepted.delete(name);
      return backingStorage.removeItem(name);
    },
  };
}
