const name = "Routing by model owner";

export const routingText = {
  name,
  notChanged: (reason: string) => `${name} was not changed. ${reason}`,
  replaced: "This change of routing was given up, because a newer /cpa routing command replaced it.",
  changedMeanwhile:
    "The connection or its settings changed while the model list was being fetched. Run the command again.",
  noOwners: (reason: string) => `The list of model owners, which it needs, is not available. ${reason}`,

  /** The setting was saved, but not everything after it worked. */
  withoutList: (isOn: boolean, reason: string) =>
    `${name} is now ${isOn ? "on" : "off"}, but not yet in use. ${reason}`,
  notRestored: (isOn: boolean, reason: string, undoReason: string) =>
    `${name} is now ${isOn ? "on" : "off"}, but the model list could not be updated, and the previous setting could not be put back. The previous model list stays in use until you run /cpa refresh.\nCause: ${reason}\nCause of the failed undo: ${undoReason}`,
  notConnected:
    "The setting is saved and applies as soon as CLIProxyAPI is connected. Run /cpa status to see what is missing.",
};
