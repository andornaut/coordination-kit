import { type StoreServiceContext, withStore } from "../context.ts";

export async function storeRebuild(context: StoreServiceContext): Promise<{
  readonly schema: 1;
  readonly verified: true;
  readonly events: number;
  readonly head: { readonly seq: number; readonly hash: string };
}> {
  return withStore(context, (store) => ({
    ...store.rebuild(),
    schema: 1 as const,
    verified: true as const,
  }));
}
