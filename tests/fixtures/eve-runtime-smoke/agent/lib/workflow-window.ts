import { defineState } from "eve/context";

/** Set by fixture_window: the session stands in for a GitHub review coordinator. */
export const windowProbe = defineState("fixture.workflow-window", () => false);
