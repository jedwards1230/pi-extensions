import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { join } from "node:path";

// Mode bits and uid do not represent Windows ACLs. Validate the profile and
// each directory below it, including existing parents of a missing log dir.
const privateWindowsDirectory = String.raw`
$ErrorActionPreference = 'Stop'
$profilePath = [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')
$dir = [IO.Path]::GetFullPath($env:OMP_TRACE_DIRECTORY)
if (-not $dir.StartsWith($profilePath + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Trace directory must be inside the Windows user profile'
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544') # Current user, SYSTEM, Administrators
$readOrTraverse = [Security.AccessControl.FileSystemRights]::ReadAndExecute -bor
  [Security.AccessControl.FileSystemRights]::Synchronize
function Assert-PrivateDirectory([string]$path) {
  $item = Get-Item -Force -LiteralPath $path
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Trace directory contains a reparse point or non-directory'
  }
  $acl = Get-Acl -LiteralPath $path
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
    throw 'Trace directory has an unexpected owner'
  }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
    # CREATOR OWNER is a placeholder for the owner of a newly created child.
    # Ignore only the inheritance template; still validate effective child ACEs.
    if ($rule.IdentityReference.Value -eq 'S-1-3-0' -and
        ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
    # Windows can grant app containers traverse rights on the profile root.
    # Deny unknown/generic rights that are not explicitly read-only.
    if ($path -ieq $dir -or ($rule.FileSystemRights -band (-bnot [int]$readOrTraverse))) {
      throw 'Trace directory grants access outside the Windows user profile'
    }
  }
}
Assert-PrivateDirectory $profilePath
$path = $profilePath
foreach ($part in $dir.Substring($profilePath.Length + 1).Split('\')) {
  $path = Join-Path $path $part
  if (-not (Test-Path -LiteralPath $path)) { [void][IO.Directory]::CreateDirectory($path) }
  Assert-PrivateDirectory $path
}
`;
const encodedAclCheck = Buffer.from(privateWindowsDirectory, "utf16le").toString("base64");

let trace: { dir: string; fd: number } | undefined;

export function appendWindowsTrace(dir: string, record: string): void {
  if (trace?.dir !== dir) {
    if (trace) {
      closeSync(trace.fd);
      trace = undefined;
    }
    const root = process.env.SystemRoot;
    if (!root) throw new Error("Windows system directory is unavailable");
    execFileSync(
      join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedAclCheck],
      {
        env: { ...process.env, OMP_TRACE_DIRECTORY: dir },
        stdio: "ignore",
        timeout: 5000,
        windowsHide: true,
      },
    );
    // Exclusive creation cannot open a planted link. Keep the descriptor so
    // later appends cannot be redirected by replacement of the path.
    const fd = openSync(
      join(dir, `${randomUUID()}.jsonl`),
      constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_WRONLY,
    );
    trace = { dir, fd };
  }
  const file = fstatSync(trace.fd);
  if (!file.isFile() || file.nlink !== 1) throw new Error("unsafe auto-mode trace file");
  appendFileSync(trace.fd, record);
}
