export const commandText = {
  description: "Show and manage the CLIProxyAPI connection",
  needsInterface:
    "/cpa needs the OMP interface. Nothing was changed. Start omp without -p or --no-ui, then run /cpa there.",
  commands: "Commands:",
  entry: (usage: string, summary: string) => `  ${usage}  ${summary}`,
  unknown: (name: string, usages: string[]) =>
    `There is no /cpa ${name} command. Available: ${usages.join(", ")}`,
  usage: (usage: string) => `Usage: ${usage}`,
  url: { usage: "/cpa url", summary: "Show the address and whether it is connected" },
};
