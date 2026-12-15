import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scaffoldSettings } from "./src/core/settings";
import { registerBeforeCompactHook } from "./src/hooks/before-compact";
import { registerBeforeTreeHook } from "./src/hooks/before-tree";
import { registerReplyCompact } from "./src/hooks/reply-compact";
import { registerPiVccCommand } from "./src/commands/pi-vcc";
import { registerPiVccUpdateCommand } from "./src/commands/pi-vcc-update";
import { registerVccRecallCommand } from "./src/commands/vcc-recall";
import { registerRecallTool } from "./src/tools/recall";

export default (pi: ExtensionAPI) => {
  scaffoldSettings();
  registerBeforeCompactHook(pi);
  registerBeforeTreeHook(pi);
  registerReplyCompact(pi);
  registerPiVccCommand(pi);
  registerPiVccUpdateCommand(pi);
  registerVccRecallCommand(pi);
  registerRecallTool(pi);
};
