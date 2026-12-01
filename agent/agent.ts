import { defineAgent, defineDynamic } from "eve";
import { currentReviewRoute } from "./lib/review-route";
import { recordReviewWindow, reviewWindowApproval } from "./lib/review-window";
import { selectRoutedModel } from "../src/models/routing";
import { reviewGatewayModel } from "../src/models/gateway-routing";
import { reviewExecutionRootBudget } from "../src/review/execution-budget";

export default defineAgent({
  // Eve runs this before every model call.
  model: defineDynamic(async (ctx) => {
    const messages = await ctx.messages();
    const route = currentReviewRoute(ctx.channel.kind, messages);
    recordReviewWindow(ctx, route);
    const selection = selectRoutedModel({
      route,
      attributes: ctx.session.auth.current?.attributes ?? null,
      channelKind: ctx.channel.kind,
      messages,
    });
    return { ...selection, model: reviewGatewayModel(selection.model) };
  }),
  // A closed review window denies further inspection (see lib/review-window).
  approval: reviewWindowApproval,
  limits: reviewExecutionRootBudget,
  compaction: {
    threshold: 0.25,
  },
  reasoning: "high",
});
