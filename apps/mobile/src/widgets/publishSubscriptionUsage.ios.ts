import { getMessages } from "gt-react-native";
import { requireOptionalNativeModule } from "expo";
import {
  subscriptionUsageTimeline,
  type SubscriptionUsageSnapshot,
} from "./subscriptionUsageSnapshot";
import type { WidgetPublishOutcome } from "./widgetPublishDiagnostics";

export async function publishSubscriptionUsage(
  snapshot: SubscriptionUsageSnapshot,
): Promise<WidgetPublishOutcome> {
  const m = await getMessages();
  if (!requireOptionalNativeModule("ExpoWidgets")) return "unavailable";
  const { default: widget } = await import("./SubscriptionUsage");
  widget.updateTimeline(subscriptionUsageTimeline(snapshot, Date.now(), m));
  return "published";
}
