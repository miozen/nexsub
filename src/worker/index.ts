import type { WorkerBindings } from "./env";
import { createApp } from "./http/app";
import { handleScheduled } from "./scheduler";

const app = createApp();

export default {
  fetch(request: Request, env: WorkerBindings, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
  async scheduled(
    controller: ScheduledController,
    env: WorkerBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    await handleScheduled(controller, env, ctx);
  },
};
