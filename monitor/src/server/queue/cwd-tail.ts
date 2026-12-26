// The short form every surface shows in place of a full path; no imports → a module below the owner views may use it.

export function getCwdTail(cwd: string): string {
  return getCwdSegments(cwd).slice(-2).join("/");
}

export function getCwdSegments(cwd: string): string[] {
  return cwd.split("/").filter((segment) => segment !== "");
}
