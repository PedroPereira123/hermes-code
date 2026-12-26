import { createFileRoute } from "@tanstack/react-router";

import { HermesManagementPage } from "../hermes/HermesManagementPage";

export const Route = createFileRoute("/_chat/hermes")({
  component: HermesManagementPage,
});
