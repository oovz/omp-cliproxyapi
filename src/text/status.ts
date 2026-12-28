export const statusText = {
  line: (label: string, state: string) => `${label}: ${state}`,
  otherProvider: "does not apply, because the current model is not from CLIProxyAPI",

  instructions: {
    label: "Developer instructions",
    developer: "on, system instructions are sent as developer messages",
    field: 'off, system instructions are sent in the "instructions" field',
    otherProtocol: "do not apply to the protocol of this model",
  },
  grammarTools: {
    label: "Native grammar tools",
    on: "on, OMP tools with a grammar are sent in their native format",
    off: "off, CLIProxyAPI does not announce them for this model, so all tools are sent as functions",
    unknown: "unknown, because the saved model list does not contain this model",
    otherProtocol: "do not apply to the protocol of this model",
  },
  cache: {
    label: "Prompt cache",
    on: "on",
    off: "off, as chosen in the OMP settings",
    unknown: "unknown, the OMP setting could not be read",
  },
};
