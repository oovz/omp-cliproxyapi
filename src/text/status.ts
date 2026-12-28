export const statusText = {
  line: (label: string, state: string) => `${label}: ${state}`,
  otherProvider: "does not apply, because the current model is not from CLIProxyAPI",

  instructions: {
    label: "Developer instructions",
    developer: "on, system instructions are sent as developer messages",
    field: 'off, system instructions are sent in the "instructions" field',
    otherProtocol: "do not apply to the protocol of this model",
  },
  cache: {
    label: "Prompt cache",
    on: "on",
    off: "off, as chosen in the OMP settings",
    unknown: "unknown, the OMP setting could not be read",
  },
};
