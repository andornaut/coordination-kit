import { basename } from "node:path";

import type { RoleEntry, RoleList } from "./types.ts";

/** Whether RECORD is its app's only role. */
export function isSingleRole(roleList: RoleList, record: RoleEntry): boolean {
  return record.codexNativeCwd
    ? record.codexNativeCwd === roleList.root
    : !Object.values(roleList.roles).some(
        (entry) => entry.app === record.app && entry.address !== record.address,
      );
}

export function sessionGroup(roleList: RoleList, record: RoleEntry): string {
  if (!isSingleRole(roleList, record)) {
    return record.app;
  }
  return (
    Object.values(roleList.roles).find((entry) => entry.cwd === roleList.root)?.app ??
    basename(roleList.root).replaceAll(/[^A-Za-z0-9_-]/g, "-")
  );
}
