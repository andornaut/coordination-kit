import { basename } from "node:path";

import type { RoleEntry, RoleList } from "./types.ts";

export function sessionGroup(roleList: RoleList, record: RoleEntry): string {
  const singleRole = record.codexNativeCwd
    ? record.codexNativeCwd === roleList.root
    : !Object.values(roleList.roles).some(
        (entry) => entry.app === record.app && entry.address !== record.address,
      );
  if (!singleRole) {
    return record.app;
  }
  return (
    Object.values(roleList.roles).find((entry) => entry.cwd === roleList.root)?.app ??
    basename(roleList.root).replaceAll(/[^A-Za-z0-9_-]/g, "-")
  );
}
