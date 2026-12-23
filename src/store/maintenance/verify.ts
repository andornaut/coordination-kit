// `store verify`: check the journal's hash chain without writing anything.
import { type StoreServiceContext, withStore } from "../context.ts";

export async function storeVerify(context: StoreServiceContext): Promise<{
  readonly schema: 1;
  readonly verified: true;
  readonly events: number;
  readonly head: { readonly seq: number; readonly hash: string };
}> {
  return withStore(
    context,
    (store) => ({ ...store.verify(), schema: 1 as const, verified: true as const }),
    { existingOnly: true },
  );
}
