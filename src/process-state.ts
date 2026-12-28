/**
 * State shared by every instance of the extension in this process. OMP runs the extension once per session,
 * subagents included, and may import its files again under another name, so neither an instance nor a
 * module variable is shared. Each module keeps its own entry under its own name.
 */
export function processState<T extends object>(name: string, create: () => T): T {
  const key = Symbol.for(`omp-cliproxyapi/${name}`);
  const slots = globalThis as { [key: symbol]: T | undefined };
  slots[key] ??= create();
  return slots[key];
}
