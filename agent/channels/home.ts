import { defineChannel, GET, HEAD } from "eve/channels";
import { landingPaths, landingResponse } from "../../src/landing/routes";

export default defineChannel({
  routes: landingPaths.flatMap((path) => [
    GET(path, async (request) => landingResponse(request)),
    HEAD(path, async (request) => landingResponse(request)),
  ]),
});
