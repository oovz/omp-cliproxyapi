const RENAME =
  'Rename "cliproxyapi" in that file to another name, or remove everything in it except "modelOverrides". Then restart OMP.';

export const profileText = {
  damagedConfig: (file: string, reason: string) =>
    `CLIProxyAPI is stopped because its settings file is damaged: ${reason}. Repair ${file}, or delete it and run /login.`,
  /** For errors that OMP classifies. They must not contain the path. */
  inAgentDirectory: (name: string) => `${name} in the OMP agent directory`,
  unreadable: "it cannot be read",
  unreadableBecause: (cause: string) => `it cannot be read (${cause})`,
  notJson: "it is not valid JSON",
  notYaml: "it is not valid YAML",
  notObject: "it must contain a JSON object",
  badField: (name: string) => `"${name}" has an invalid value`,

  providerDefined: (path: string) =>
    `CLIProxyAPI is off because ${path} already defines a provider named "cliproxyapi". ${RENAME} Until then, OMP itself can send a saved CLIProxyAPI key to the address in that file.`,
  unreadableModels: (path: string, reason: string) =>
    `CLIProxyAPI is off because ${path} cannot be read, so it may define a provider named "cliproxyapi". Repair the file, then restart OMP. If it does define one, OMP itself can send a saved CLIProxyAPI key to the address there. Details: ${reason}`,
};
