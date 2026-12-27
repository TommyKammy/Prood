// Deliberately compressed smoke gates. See docs/external-monitoring.md for windows.
export const limits = {
  api: "=0", worker: "=0", collection: "=0", poll: ">=120",
  auditAge: ">=1800", auditFailure: ">0",
  automationAge: ">=300", held: ">0", deliveryFailure: ">0",
  schedulesAge: ">=120", scheduleFailure: ">0",
  emailAge: ">=300", emailFailure: ">0", aiExpired: ">0", aiFailure: ">=3",
};
