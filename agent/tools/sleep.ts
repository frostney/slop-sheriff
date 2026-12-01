import { defineWorkflowTool } from "eve/tools";
import { reviewSleep, reviewSleepDefinition } from "../lib/review-sleep";

export default defineWorkflowTool({ ...reviewSleepDefinition, execute: reviewSleep });
