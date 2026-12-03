import { handleRequest, handleScheduled } from "./handler";
import type { Env } from "./types";

// Worker entrypoint. The runtime treats every non-handler export as an entrypoint, so this module
// exports only the Durable Object class and the default handler.
export { Inbox } from "./inbox";

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    return handleScheduled(env);
  },
};
