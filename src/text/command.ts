export const commandText = {
  root: "/cpa",
  description: "Show and manage the CLIProxyAPI connection",
  needsInterface:
    "/cpa needs the OMP interface. Nothing was changed. Start omp without -p or --no-ui, then run /cpa there.",
  commands: "Commands:",
  entry: (usage: string, summary: string) => `  ${usage}  ${summary}`,
  /** Does not repeat what was typed, because it can be a pasted key. */
  unknown: (usages: string[]) => `There is no such /cpa command. Available: ${usages.join(", ")}`,
  usage: (usage: string) => `Usage: ${usage}`,
  status: { usage: "/cpa status", summary: "Show the connection, the model list and the current model" },
  refresh: { usage: "/cpa refresh", summary: "Get the model list again" },
  routing: {
    usage: "/cpa routing [on|off]",
    summary: "Show or change whether the owner of a model decides its protocol",
  },
  url: { usage: "/cpa url [address]", summary: "Show the address, or change it" },
  key: { usage: "/cpa key", summary: "Change the API key" },
};
