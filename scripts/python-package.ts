/** Shared PyPI/release staging for `eden-client`: keep publish validation and real publishing byte-identical. */
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export function stagePythonPackage(root: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const src = join(root, "packages", "client-python");
  for (const f of ["eden_client", "pyproject.toml", "setup.cfg", "README.md"])
    cpSync(join(src, f), join(dest, f), { recursive: true });
  cpSync(join(root, "LICENSE"), join(dest, "LICENSE"));
  rmSync(join(dest, "eden_client", "__pycache__"), { recursive: true, force: true });
}
