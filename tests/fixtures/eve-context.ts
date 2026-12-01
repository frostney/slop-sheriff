import {
  ContextContainer,
  contextStorage as sdkContextStorage,
} from "../../node_modules/eve/dist/src/context/container.js";
// @ts-expect-error Eve 1.6 ships this module without declarations.
import * as serialize from "../../node_modules/eve/dist/src/context/serialize.js";

export { ContextContainer };

// Eve's real container, storage and serialization, so tests run hooks and
// state against the same durable context the runtime uses.
const sdkSerialize = serialize as {
  serializeContext(context: ContextContainer): Record<string, unknown>;
  deserializeContext(serialized: Record<string, unknown>): Promise<ContextContainer>;
};

// Eve declares some optional AlsContext properties that its container
// implements with getters returning undefined; exactOptionalPropertyTypes
// rejects that, though it is the runtime's own container.
type AlsContext = Parameters<typeof sdkContextStorage.run>[0];

export const contextStorage = {
  run<T>(context: ContextContainer, callback: () => T): T {
    return sdkContextStorage.run(context as unknown as AlsContext, callback);
  },
};

export function serializeContext(context: ContextContainer): Record<string, unknown> {
  return sdkSerialize.serializeContext(context);
}

export function deserializeContext(serialized: Record<string, unknown>): Promise<ContextContainer> {
  return sdkSerialize.deserializeContext(serialized);
}
